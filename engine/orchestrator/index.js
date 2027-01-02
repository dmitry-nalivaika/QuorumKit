/**
 * index.js
 * Main Orchestrator entry point (FR-001 through FR-016).
 *
 * Exported `runOrchestrator` is the testable core.
 * The bottom of this file is the CLI entry point for GHA.
 */

import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

import { loadPipelines } from './pipeline-loader.js';
import { matchEvent } from './router.js';
import {
  loadState, saveState, postAuditEntry,
  upsertLiveStatus, findDedupKeyHit, getRunStartedAt,
} from './state-manager.js';
import { invokeAgent, invokeAgentV2 } from './agent-invoker.js';
import { isApproveCommand, checkApprovalTimeout, verifyApproverPermission } from './approval-gate.js';
import { createGitHubClient } from './github-client.js';
import { computeDedupKey } from './dedup-key.js';
import { resolveTransition } from './router-v2.js';
import { evaluate as evaluateLoopBudget, mergeBudget } from './loop-budget.js';
import { resolveRuntime, loadRuntimeRegistry } from './runtime-registry.js';
import { parseApmMsg, validateContext as validateMsgContext, OUTCOMES } from './apm-msg-parser.js';
import { resolveLogin, loginMapsToAgent, loadIdentities } from './identity-registry.js';
import { buildTrustedSet } from './trusted-authors.js';

const APPROVAL_TIMEOUT_DEFAULT_HOURS = 72;
const STEP_TIMEOUT_DEFAULT_MINUTES = 60;     // FR-019, ADR-007 §4

// Scheduled reconciler (v3.3.2). The engine labels an issue while its run is awaiting an agent so the
// cron scan can find those issues with one cheap query instead of reading every open issue's comments.
export const AWAITING_LABEL = 'status:awaiting-agent';
const RUN_LOOKUP_SKEW_MS = 10_000;           // runner vs. GitHub clock skew when matching agent runs
const MARKER_ORPHAN_GRACE_MS = 10 * 60_000;  // result marker with no findable agent run: trust it after this
const RECONCILE_EVENT_GRACE_MS = 2 * 60_000;  // let workflow_run delivery handle a just-finished run first
const FAILED_RUN_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure']);

// ─── Exported core (fully testable with injected dependencies) ───────────────

export async function runOrchestrator({
  client, event, pipelines, owner, repo, aiTool,
  // v2-specific (optional — pure dependency injection for tests):
  runtimeRegistry, identities, env, clock,
  // Extra trusted audit/live-status authors from src/agent-identities.yml (FR-483-032).
  orchestratorLogins,
}) {
  // Every handler receives `event`, so the trusted author set travels with it.
  event = { ...event, trustedLogins: buildTrustedSet(orchestratorLogins) };
  const { issueNumber } = event;

  // ── Scheduled sweep: recover runs whose agent finished (or died) without an event reaching us ──
  if (event.type === 'schedule.reconcile') {
    await reconcileAwaitingRuns({ client, event, pipelines, owner, repo, runtimeRegistry, identities, env, clock });
    return;
  }

  // ── FR-016/FR-026: per-event idempotency (audit-channel dedup) ──────────
  // Compute the dedup key from the raw event payload if the caller passed one.
  // The CLI normaliseEvent attaches `_rawEventName` and `_rawPayload` for this.
  if (event._rawEventName && issueNumber) {
    const dedupKey = computeDedupKey(event._rawEventName, event._rawPayload ?? {});
    if (dedupKey) {
      const hit = await findDedupKeyHit(client, owner, repo, issueNumber, dedupKey, { trustedLogins: event.trustedLogins });
      if (hit) {
        console.log(`[orchestrator] dedup hit for ${dedupKey} — skipping`);
        return;
      }
      // Stash on event so downstream helpers can persist it on the audit comment.
      event._dedupKey = dedupKey;
    }
  }

  // ── Handle /approve comment ─────────────────────────────────────────────
  if (event.type === 'issue_comment.created' && event.comment) {
    if (isApproveCommand(event.comment.body)) {
      await handleApproveComment({ client, event, pipelines, owner, repo, aiTool });
      return;
    }
    // ── v2 apm-msg ingestion path ────────────────────────────────────────
    if (identities && pipelines.some(p => p.schemaVersion === '2')) {
      await handleAgentComment({ client, event, pipelines, owner, repo, runtimeRegistry, identities, env, clock });
    }
    return;
  }

  // ── workflow_run.completed bypasses the router — it resumes an active run ──
  // The event carries no issue labels so matchEvent would never find a pipeline.
  // Instead we load state from the issue, look up the pipeline by name, and advance.
  if (event.type.startsWith('workflow_run.') && issueNumber) {
    const state = await loadState(client, owner, repo, issueNumber, { trustedLogins: event.trustedLogins });
    if (state && state.status === 'awaiting-agent') {
      const pipeline = pipelines.find(p => p.name === state.pipelineName);
      if (pipeline) {
        if (pipeline.schemaVersion === '2') {
          await handleV2WorkflowRunCompleted({
            client, event, pipeline, state, owner, repo,
            runtimeRegistry, identities, env, clock,
          });
        } else {
          await handleWorkflowRunCompleted({ client, event, pipeline, state, owner, repo, aiTool });
        }
      }
    }
    return;
  }

  // ── Route incoming event to a pipeline ─────────────────────────────────
  const pipeline = matchEvent(event, pipelines);
  if (!pipeline) {
    const msg = `⚪ Event \`${event.type}\` did not match any pipeline rule. Reason: \`no-rule-match\`. No action taken.`;
    // Suppress noise: issues.labeled fires for every label applied (e.g. priority:low,
    // agent:ba, status:needs-info). Only the type:* labels match a pipeline rule;
    // the rest would flood every issue with useless no-rule-match comments.
    if (issueNumber && event.type !== 'issues.labeled') {
      await postAuditEntry(client, owner, repo, issueNumber, msg);
    } else {
      console.log(`[orchestrator] ${msg}`);
    }
    return;
  }

  // ── Load existing state ─────────────────────────────────────────────────
  let state = await loadState(client, owner, repo, issueNumber, { trustedLogins: event.trustedLogins });

  // ── Suppress issues.labeled on an active run ────────────────────────────
  // Triage applies several labels (priority:low, agent:ba, etc.) after the
  // type:* label that started the pipeline. Guard against re-triggering.
  if (event.type === 'issues.labeled' && state &&
      state.status !== 'completed' && state.status !== 'failed' && state.status !== 'timed-out') {
    console.log(`[orchestrator] Suppressing issues.labeled on active run ${state.runId}`);
    return;
  }

  if (!state) {
    state = newRunState(pipeline, event.type);
    await saveState(
      client, owner, repo, issueNumber, state,
      `🚀 Pipeline **${pipeline.name}** started (run \`${state.runId}\`). Trigger: \`${event.type}\`.`
    );
  }

  if (state.status === 'completed' || state.status === 'timed-out' || state.status === 'failed') {
    return;
  }

  if (pipeline.schemaVersion === '2') {
    await advanceV2Pipeline({
      client, event, pipeline, state, owner, repo,
      runtimeRegistry, identities, env, clock,
    });
    return;
  }

  await advancePipeline({ client, event, pipeline, state, owner, repo, aiTool });
}

// ─── Internal helpers ────────────────────────────────────────────────────────

async function advancePipeline({ client, event, pipeline, state, owner, repo, aiTool }) {
  const { issueNumber, ref } = event;
  const step = pipeline.steps[state.currentStepIndex];

  if (!step) {
    state.status = 'completed';
    state.updatedAt = now();
    await saveState(client, owner, repo, issueNumber, state,
      `✅ Pipeline **${state.pipelineName}** completed successfully (run \`${state.runId}\`).`
    );
    return;
  }

  // ── Approval gate check ─────────────────────────────────────────────────
  if (step.approval === 'required' && state.status !== 'awaiting-approval') {
    const timeoutHours = step.approval_timeout_hours ?? APPROVAL_TIMEOUT_DEFAULT_HOURS;
    const timeoutAt = new Date(Date.now() + timeoutHours * 3600 * 1000).toISOString();
    state.status = 'awaiting-approval';
    state.approvalGate = { requestedAt: now(), timeoutAt, approvedBy: null };
    state.updatedAt = now();
    await saveState(client, owner, repo, issueNumber, state,
      `🔐 Approval required before step **${step.name}**.\n\nPost \`/approve\` to continue. Gate expires at \`${timeoutAt}\`.`
    );
    return;
  }

  // ── Timeout check ───────────────────────────────────────────────────────
  if (state.status === 'awaiting-approval' && checkApprovalTimeout(state.approvalGate)) {
    state.status = 'timed-out';
    state.updatedAt = now();
    await saveState(client, owner, repo, issueNumber, state,
      `⏰ Approval gate for step **${step.name}** timed out. Pipeline run \`${state.runId}\` is now \`timed-out\`. No further agents will be invoked.`
    );
    return;
  }

  // ── Invoke the agent ────────────────────────────────────────────────────
  state.status = 'running';
  state.steps[state.currentStepIndex].status = 'running';
  state.steps[state.currentStepIndex].startedAt = now();
  state.updatedAt = now();
  await saveState(client, owner, repo, issueNumber, state,
    `⚙️ Invoking agent **${step.agent}** (step \`${step.name}\`, ${state.currentStepIndex + 1}/${pipeline.steps.length}).`
  );

  try {
    await invokeAgent(client, owner, repo, step.agent, issueNumber, ref ?? 'main', aiTool, {
      pipeline_id: event.pipeline_id,
      worktree_path: event.worktree_path,
    });
  } catch (err) {
    const isInvalidTool = err.message.includes('INVALID_AI_TOOL');
    state.status = 'failed';
    state.steps[state.currentStepIndex].status = 'failed';
    state.steps[state.currentStepIndex].completedAt = now();
    state.updatedAt = now();
    await saveState(client, owner, repo, issueNumber, state,
      `❌ Pipeline **${state.pipelineName}** failed at step **${step.name}**.\n\nError: ${err.message}\n\n` +
      (isInvalidTool ? 'Fix the `aiTool` value in `.apm-project.json` and re-trigger the pipeline.' : 'No further agents will be invoked.')
    );
    return;
  }

  // ── Pause — wait for workflow_run.completed before advancing ───────────
  // Prevents instant fake "completed" pipelines. The next step runs only after
  // the agent's GHA workflow finishes and triggers a workflow_run event.
  state.status = 'awaiting-agent';
  state.steps[state.currentStepIndex].status = 'awaiting-agent';
  state.updatedAt = now();
  await saveState(client, owner, repo, issueNumber, state,
    `⏳ Waiting for agent **${step.agent}** to complete (step \`${step.name}\`, ${state.currentStepIndex + 1}/${pipeline.steps.length}).`
  );
}

/**
 * Handle workflow_run.completed: match to the awaiting-agent step, mark it done,
 * advance the pipeline.
 */
async function handleWorkflowRunCompleted({ client, event, pipeline, state, owner, repo, aiTool }) {
  const { issueNumber, ref } = event;
  if (state.status !== 'awaiting-agent') return;

  const step = pipeline.steps[state.currentStepIndex];
  if (!step) return;

  // Only advance if the workflow name matches the expected agent
  if (event.workflowName && !event.workflowName.toLowerCase().includes(step.agent.toLowerCase())) {
    console.log(`[orchestrator] workflow_run.completed for '${event.workflowName}' does not match expected '${step.agent}' — ignoring`);
    return;
  }

  const outcome = event.workflowConclusion ?? 'unknown';

  if (outcome === 'failure' || outcome === 'cancelled') {
    state.status = 'failed';
    state.steps[state.currentStepIndex].status = 'failed';
    state.steps[state.currentStepIndex].completedAt = now();
    state.steps[state.currentStepIndex].outcome = outcome;
    state.updatedAt = now();
    await saveState(client, owner, repo, issueNumber, state,
      `❌ Agent **${step.agent}** workflow finished with \`${outcome}\`. Pipeline **${state.pipelineName}** is now \`failed\`.`
    );
    return;
  }

  state.steps[state.currentStepIndex].status = 'completed';
  state.steps[state.currentStepIndex].completedAt = now();
  state.steps[state.currentStepIndex].outcome = outcome;
  state.currentStepIndex += 1;
  state.status = 'running';
  state.updatedAt = now();
  await saveState(client, owner, repo, issueNumber, state,
    `✅ Agent **${step.agent}** completed (step \`${step.name}\`).`
  );

  await advancePipeline({ client, event, pipeline, state, owner, repo, aiTool });
}

async function handleApproveComment({ client, event, pipelines, owner, repo, aiTool }) {
  const { issueNumber } = event;
  const username = event.comment.user;

  const state = await loadState(client, owner, repo, issueNumber, { trustedLogins: event.trustedLogins });
  if (!state || state.status !== 'awaiting-approval') return;

  const pipeline = pipelines.find(p => p.name === state.pipelineName);
  if (!pipeline) return;

  const hasPermission = await verifyApproverPermission(client, owner, repo, username);
  if (!hasPermission) {
    await postAuditEntry(client, owner, repo, issueNumber,
      `🚫 Approval from @${username} rejected — insufficient repository permissions (requires \`write\`, \`maintain\`, or \`admin\`). Gate remains open.`
    );
    return;
  }

  state.status = 'running';
  state.approvalGate.approvedBy = username;
  state.updatedAt = now();
  await saveState(client, owner, repo, issueNumber, state,
    `✅ Approval granted by @${username}. Resuming pipeline **${state.pipelineName}**.`
  );

  await advancePipeline({ client, event, pipeline, state, owner, repo, aiTool });
}

function newRunState(pipeline, triggerEvent) {
  return {
    runId: randomUUID(),
    pipelineName: pipeline.name,
    triggerEvent,
    status: 'pending',
    currentStepIndex: 0,
    steps: pipeline.steps.map(s => ({
      name: s.name,
      status: 'pending',
      startedAt: null,
      completedAt: null,
      outcome: null,
    })),
    approvalGate: { requestedAt: null, timeoutAt: null, approvedBy: null },
    updatedAt: now(),
  };
}

// ─── v2 dispatch ───────────────────────────────────────────────────────────

function newV2RunState(pipeline, triggerEvent) {
  return {
    runId: randomUUID(),
    pipelineName: pipeline.name,
    triggerEvent,
    schemaVersion: '2',
    status: 'pending',
    currentStep: pipeline.entry,
    currentIteration: 1,
    iterations: {},      // edgeKey → count
    totalSteps: 0,
    runtime_used: null,
    outcome: null,
    approvalGate: { requestedAt: null, timeoutAt: null, approvedBy: null },
    updatedAt: now(),
  };
}

async function advanceV2Pipeline({
  client, event, pipeline, state, owner, repo,
  runtimeRegistry, identities, env, clock,
}) {
  const { issueNumber, ref } = event;

  // First time? Adopt v2 fields.
  if (!state.schemaVersion) {
    Object.assign(state, newV2RunState(pipeline, event.type), {
      runId: state.runId, pipelineName: state.pipelineName,
    });
  }

  const stepDef = pipeline.steps.find(s => s.name === state.currentStep);
  if (!stepDef) {
    state.status = 'completed';
    state.updatedAt = now();
    await persistV2(client, owner, repo, issueNumber, event, state, `✅ Pipeline **${pipeline.name}** completed (run \`${state.runId}\`).`);
    return;
  }

  // ── Approval gate ─────────────────────────────────────────────────────
  if (stepDef.approval === 'required' && state.status !== 'awaiting-approval') {
    const timeoutHours = stepDef.approval_timeout_hours ?? APPROVAL_TIMEOUT_DEFAULT_HOURS;
    const timeoutAt = new Date(Date.now() + timeoutHours * 3600 * 1000).toISOString();
    state.status = 'awaiting-approval';
    state.approvalGate = { requestedAt: now(), timeoutAt, approvedBy: null };
    state.updatedAt = now();
    await persistV2(client, owner, repo, issueNumber, event, state,
      `🔐 Approval required before step **${stepDef.name}**. Post \`/approve\` to continue. Gate expires at \`${timeoutAt}\`.`);
    return;
  }

  // ── Resolve runtime ───────────────────────────────────────────────────
  const resolution = runtimeRegistry
    ? resolveRuntime({ registry: runtimeRegistry, agent: stepDef.agent, stepRuntime: stepDef.runtime })
    : { error: 'runtime-unresolved', detail: { agent: stepDef.agent, tried: { step: stepDef.runtime ?? null, agent: null, project: null } } };

  if (resolution.error === 'runtime-unresolved') {
    state.status = 'failed';
    state.outcome = 'runtime-unresolved';
    state.updatedAt = now();
    await persistV2(client, owner, repo, issueNumber, event, state,
      `❌ Runtime unresolved for agent **${stepDef.agent}**. Tried (step: ${resolution.detail.tried.step ?? '∅'}, agent: ${resolution.detail.tried.agent ?? '∅'}, project: ${resolution.detail.tried.project ?? '∅'}).`);
    return;
  }

  state.runtime_used = resolution.name;
  state.status = 'running';
  state.totalSteps = (state.totalSteps ?? 0) + 1;
  state.updatedAt = now();

  await persistV2(client, owner, repo, issueNumber, event, state,
    `⚙️ Invoking **${stepDef.agent}** (step \`${stepDef.name}\`, iteration ${state.currentIteration}, runtime \`${resolution.name}\`).`);

  const dispatchStartedAt = now();
  try {
    const r = await invokeAgentV2({
      client, owner, repo, agent: stepDef.agent, ref: ref ?? 'main',
      issueNumber, runId: state.runId, step: stepDef.name,
      iteration: state.currentIteration,
      runtime: resolution.runtime, runtimeName: resolution.name,
      pipeline_id: event.pipeline_id,
      worktree_path: event.worktree_path,
      env, clock,
    });
    state.runtime_retries = r.retries;
  } catch (err) {
    state.status = 'failed';
    state.outcome = err.code === 'runtime-credential-missing' ? 'runtime-credential-missing'
                  : err.code === 'runtime-error' ? 'runtime-error'
                  : err.code === 'RUNTIME_KIND_NOT_ENABLED' ? 'runtime-error'
                  : 'failed';
    state.updatedAt = now();
    const detail = err.code === 'runtime-credential-missing'
      ? `secret reference \`${err.credential_ref}\` could not be resolved`
      : err.message;
    await persistV2(client, owner, repo, issueNumber, event, state,
      `❌ Step **${stepDef.name}** failed: ${state.outcome} — ${detail}`);
    return;
  }

  state.status = 'awaiting-agent';
  state.updatedAt = now();
  state.awaitingSince = now();
  // Taken BEFORE the dispatch call so the agent run (created after it) is never older than this.
  state.dispatchedAt = dispatchStartedAt;
  await persistV2(client, owner, repo, issueNumber, event, state,
    `⏳ Waiting for **${stepDef.agent}** to post an apm-msg result (step \`${stepDef.name}\`, iteration ${state.currentIteration}).`);
}

async function handleV2WorkflowRunCompleted({
  client, event, pipeline, state, owner, repo,
  runtimeRegistry, identities, env, clock,
}) {
  const { issueNumber } = event;
  if (state.status !== 'awaiting-agent') return;

  const stepDef = pipeline.steps.find(s => s.name === state.currentStep);
  if (!stepDef) return;
  if (!workflowMatchesAgent(event, stepDef.agent)) return;

  // A run created before this iteration was dispatched belongs to an earlier iteration (the
  // reconciler may already have settled it and re-dispatched). Judging it against the current
  // iteration would wrongly end the run as `runtime-error`.
  if (event.workflowCreatedAt && state.dispatchedAt &&
      new Date(event.workflowCreatedAt).getTime() < new Date(state.dispatchedAt).getTime() - RUN_LOOKUP_SKEW_MS) {
    console.log(`[orchestrator] workflow_run created ${event.workflowCreatedAt} predates dispatch ${state.dispatchedAt} — stale, ignoring`);
    return;
  }

  // FR-019: per-step timeout — if the awaiting window exceeded the step's
  // declared timeout_minutes, synthesize a `timeout` outcome and let the
  // pipeline's transition table decide what to do next.
  if (await maybeTimeoutStep({ client, event, pipeline, state, stepDef, owner, repo, identities, env, clock, runtimeRegistry })) {
    return;
  }

  // #378: dispatched agent workflows report their result in a bot-authored comment carrying a
  // machine-readable marker. Bot comments never reach handleAgentComment (the workflow skips bot
  // senders), so the finished run is where we pick the result up and drive the transition. The
  // marker wins over the conclusion: an agent that fails on purpose (blocker, needs-human) exits
  // non-zero, but it did report why, and the pipeline's transition table decides what happens.
  const reported = await findReportedOutcome({ client, owner, repo, issueNumber, state, stepDef, identities });
  if (reported) {
    await applyStepOutcome({
      client, event, pipeline, state, stepDef,
      outcome: reported.outcome, summary: reported.summary,
      owner, repo, runtimeRegistry, identities, env, clock,
    });
    return;
  }

  if (event.workflowConclusion === 'failure' || event.workflowConclusion === 'cancelled') {
    await failStepWithRuntimeError({ client, owner, repo, event, state, stepDef, conclusion: event.workflowConclusion });
    return;
  }

  // Otherwise we wait for the agent's apm-msg comment to drive the transition;
  // no state change here. The comment-handler does the work.
}

/** The agent's workflow ended badly and reported nothing: end the run with `runtime-error`. */
async function failStepWithRuntimeError({ client, owner, repo, event, state, stepDef, conclusion }) {
  state.status = 'failed';
  state.outcome = 'runtime-error';
  state.updatedAt = now();
  await persistV2(client, owner, repo, event.issueNumber, event, state,
    `❌ Agent workflow for **${stepDef.agent}** finished with \`${conclusion}\` — outcome \`runtime-error\`.`);
}

/**
 * Does this finished workflow belong to the agent the active step is waiting on?
 * Real workflow names ("Developer Agent (Copilot)") never contain the agent slug ("dev-agent"),
 * so the name check alone dropped every genuine run (#378). The workflow file path is exact:
 * `.github/workflows/copilot-agent-<slug>.yml` (or `agent-<slug>.yml` for the Claude family).
 * The name check remains as a fallback for payloads without a path.
 */
function workflowMatchesAgent(event, agent) {
  const slug = agent.replace(/-agent$/, '').toLowerCase();
  if (event.workflowPath) {
    const file = event.workflowPath.split('/').pop().toLowerCase();
    return file === `copilot-agent-${slug}.yml` || file === `agent-${slug}.yml`;
  }
  if (event.workflowName) return event.workflowName.toLowerCase().includes(agent.toLowerCase());
  return true;
}

const RESULT_MARKER_RE =
  /<!--\s*apm:run_id=(\S+)\s+step=(\S+)\s+iteration=(\d+)\s+runtime=\S+\s+outcome=(\S+?)\s*-->/;

/**
 * Find the result an agent reported for the active step of this run, from the
 * `<!-- apm:run_id=… step=… iteration=… outcome=… -->` marker its comment carries.
 * The marker must match the run, step and iteration currently awaited (so results from earlier
 * iterations or other runs are ignored), carry a known outcome, and come from the login mapped
 * to the expected agent (FR-013). Returns the newest match, or null.
 */
async function findReportedOutcome({ client, owner, repo, issueNumber, state, stepDef, identities }) {
  if (!identities || typeof client.listComments !== 'function') return null;
  const comments = await client.listComments(owner, repo, issueNumber);
  const expected = stepDef.agent;
  const candidates = [];
  for (const c of comments) {
    const m = typeof c.body === 'string' ? c.body.match(RESULT_MARKER_RE) : null;
    if (!m) continue;
    const [, runId, step, iteration, outcome] = m;
    if (runId !== state.runId || step !== state.currentStep) continue;
    if (Number(iteration) !== Number(state.currentIteration)) continue;
    if (!OUTCOMES.includes(outcome)) continue;
    if (!loginMapsToAgent(identities, c.user?.login ?? c.user, expected)) continue;
    candidates.push({ outcome, summary: markerSummary(c.body), at: c.created_at });
  }
  candidates.sort((a, b) => new Date(b.at) - new Date(a.at));
  return candidates[0] ?? null;
}

/** First non-header line of the agent's comment, trimmed to the apm-msg summary limit. */
function markerSummary(body) {
  const line = body.split('\n').map(l => l.trim())
    .find(l => l && !l.startsWith('**[QuorumKit') && !l.startsWith('<!--') && !l.startsWith('PR:'));
  return (line ?? 'Agent reported an outcome.').slice(0, 280);
}

async function handleAgentComment({ client, event, pipelines, owner, repo, runtimeRegistry, identities, env, clock }) {
  const { issueNumber } = event;
  const author = event.comment.user;

  const state = await loadState(client, owner, repo, issueNumber, { trustedLogins: event.trustedLogins });
  if (!state || state.schemaVersion !== '2') return; // v1 doesn't ingest apm-msg
  if (state.status === 'completed' || state.status === 'failed' || state.status === 'timed-out') return;

  const pipeline = pipelines.find(p => p.name === state.pipelineName);
  if (!pipeline) return;

  const stepDef = pipeline.steps.find(s => s.name === state.currentStep);
  if (!stepDef) return;

  // FR-019: per-step timeout — synthesize `timeout` outcome if the agent
  // has been silent past the step's declared `timeout_minutes`. Runs before
  // the identity check so a stale gate doesn't block forever on non-agent
  // chatter.
  if (await maybeTimeoutStep({ client, event, pipeline, state, stepDef, owner, repo, identities, env, clock, runtimeRegistry })) {
    return;
  }

  // FR-013: Identity check — comment author must map to the expected agent.
  const identityAgent = resolveLogin(identities, author);
  const expectedAgent = stepDef.agent;
  // Agent slugs in identities map can be e.g. "qa-agent", but step.agent may be "qa".
  // We accept either exact match or matching after stripping "-agent" suffix.
  const matches = identityAgent === expectedAgent
                || identityAgent === `${expectedAgent}-agent`
                || identityAgent?.replace(/-agent$/, '') === expectedAgent;
  if (!identityAgent || !matches) {
    // Silent for non-agent authors (FR-011 acceptance: protocol-ignored: non-agent-author)
    if (!identityAgent) return;
    // Wrong agent posted — treat as protocol-violation only if a fence is present.
  }

  // Parse the apm-msg block.
  const parsed = parseApmMsg(event.comment.body);
  if (!parsed.ok) {
    if (parsed.reason === 'no-block' && !identityAgent) return; // ordinary human comment
    state.status = 'failed';
    state.outcome = 'protocol-violation';
    state.updatedAt = now();
    await persistV2(client, owner, repo, issueNumber, event, state,
      `❌ Protocol violation (\`${parsed.reason}\`) on step **${stepDef.name}**. Redacted excerpt: \`\`\`\n${parsed.redacted}\n\`\`\``);
    return;
  }

  // Context check (runId, step, agent, iteration)
  const ctxErr = validateMsgContext(parsed.message, {
    runId: state.runId,
    expectedStep: stepDef.name,
    expectedAgent: parsed.message.agent, // accept whatever the agent claims if it parses
    expectedIteration: state.currentIteration,
  });
  if (ctxErr) {
    state.status = 'failed';
    state.outcome = 'protocol-violation';
    state.updatedAt = now();
    await persistV2(client, owner, repo, issueNumber, event, state,
      `❌ Protocol violation (\`${ctxErr}\`) on step **${stepDef.name}**.`);
    return;
  }

  await applyStepOutcome({
    client, event, pipeline, state, stepDef,
    outcome: parsed.message.outcome, summary: parsed.message.summary,
    owner, repo, runtimeRegistry, identities, env, clock,
  });
}

/**
 * Apply an agent's declared outcome to the active run: resolve the transition,
 * enforce the loop budget, persist state, and dispatch the next step. Shared by
 * the apm-msg comment path and the workflow_run result-marker path (#378).
 */
async function applyStepOutcome({
  client, event, pipeline, state, stepDef, outcome, summary,
  owner, repo, runtimeRegistry, identities, env, clock,
}) {
  const { issueNumber } = event;
  state.outcome = outcome;
  state.lastSummary = summary;

  // Resolve transition for this outcome.
  const next = resolveTransition(pipeline, stepDef.name, outcome);
  if (!next) {
    // Terminal outcomes without a transition end the run.
    state.status = (outcome === 'success') ? 'completed'
                 : (outcome === 'needs-human') ? 'failed'
                 : 'failed';
    state.updatedAt = now();
    if (outcome === 'needs-human' && typeof client.addLabels === 'function') {
      await client.addLabels(owner, repo, issueNumber, ['status:needs-human']);
    }
    await persistV2(client, owner, repo, issueNumber, event, state,
      `🏁 Step **${stepDef.name}** outcome \`${outcome}\` — no transition declared; run ${state.status}.`);
    return;
  }

  // Loop-budget check on backward edges (FR-005).
  const budget = mergeBudget(pipeline.loopBudget);
  const runStartedAt = await getRunStartedAt(client, owner, repo, issueNumber, { trustedLogins: event.trustedLogins });
  const verdict = evaluateLoopBudget({
    budget,
    iterations: state.iterations ?? {},
    totalSteps: state.totalSteps ?? 0,
    runStartedAt: runStartedAt ?? state.updatedAt,
    now: now(),
    fromStep: stepDef.name,
    toStep: next.to,
    isBackward: next.isBackward,
  });

  if (!verdict.allowed) {
    state.status = 'loop-budget-exceeded';
    state.updatedAt = now();
    if (typeof client.addLabels === 'function') {
      await client.addLabels(owner, repo, issueNumber, ['status:needs-human', 'status:loop-budget-exceeded']);
    }
    const history = Object.entries(state.iterations ?? {})
      .map(([k, v]) => `\n  - \`${k}\`: ${v}`).join('') || ' _(none)_';
    await persistV2(client, owner, repo, issueNumber, event, state,
      `🛑 **Loop budget exceeded** (\`${verdict.reason}\`) on edge \`${verdict.edgeKey}\`. Iteration history:${history}\n\nDetails: \`${JSON.stringify(verdict.detail)}\``);
    return;
  }

  // Increment edge iteration if backward.
  if (next.isBackward) {
    state.iterations = { ...(state.iterations ?? {}), [verdict.edgeKey]: verdict.nextEdgeIteration };
    state.currentIteration = verdict.nextEdgeIteration;
    state.currentEdgeKey = verdict.edgeKey;
  } else {
    state.currentIteration = 1;
    state.currentEdgeKey = null;
  }

  state.currentStep = next.to;
  state.status = 'running';
  state.updatedAt = now();

  await persistV2(client, owner, repo, issueNumber, event, state,
    `✅ Step **${stepDef.name}** → **${next.to}** (\`${outcome}\`${next.isBackward ? `, iteration ${state.currentIteration}` : ''}).`);

  // Continue dispatching.
  await advanceV2Pipeline({
    client,
    event: { ...event, type: 'orchestrator.continue' },
    pipeline, state, owner, repo,
    runtimeRegistry, identities, env, clock,
  });
}

/**
 * FR-019: per-step timeout. If the run has been waiting for the active step
 * past its declared `timeout_minutes` (default `STEP_TIMEOUT_DEFAULT_MINUTES`),
 * synthesize a `timeout` outcome and let the pipeline's transitions decide
 * what happens next. If no transition is declared for `timeout`, the run is
 * marked `timed-out` (terminal). Returns true when the timeout fired and the
 * caller should stop processing the original event.
 */
async function maybeTimeoutStep({
  client, event, pipeline, state, stepDef, owner, repo,
  identities, env, clock, runtimeRegistry,
}) {
  if (state.status !== 'awaiting-agent') return false;
  const timeoutMinutes = stepDef.timeout_minutes ?? STEP_TIMEOUT_DEFAULT_MINUTES;
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) return false;

  const baseline = state.awaitingSince
    ?? state.updatedAt
    ?? (await getRunStartedAt(client, owner, repo, event.issueNumber, { trustedLogins: event.trustedLogins }));
  if (!baseline) return false;

  const elapsedMs = Date.now() - new Date(baseline).getTime();
  if (elapsedMs <= timeoutMinutes * 60_000) return false;

  const next = resolveTransition(pipeline, stepDef.name, 'timeout');
  state.outcome = 'timeout';
  state.updatedAt = now();
  state.awaitingSince = null;

  if (!next) {
    state.status = 'timed-out';
    if (typeof client.addLabels === 'function') {
      await client.addLabels(owner, repo, event.issueNumber, ['status:needs-human', 'status:step-timeout']);
    }
    await persistV2(client, owner, repo, event.issueNumber, event, state,
      `⏰ Step **${stepDef.name}** timed out after ${timeoutMinutes} minutes — no \`timeout\` transition declared. Run \`timed-out\`.`);
    return true;
  }

  // Re-use the loop-budget gate so a runaway timeout-fail-loop still trips.
  const budget = mergeBudget(pipeline.loopBudget);
  const verdict = evaluateLoopBudget({
    budget,
    iterations: state.iterations ?? {},
    totalSteps: state.totalSteps ?? 0,
    runStartedAt: (await getRunStartedAt(client, owner, repo, event.issueNumber, { trustedLogins: event.trustedLogins })) ?? state.updatedAt,
    now: now(),
    fromStep: stepDef.name,
    toStep: next.to,
    isBackward: next.isBackward,
  });

  if (!verdict.allowed) {
    state.status = 'loop-budget-exceeded';
    if (typeof client.addLabels === 'function') {
      await client.addLabels(owner, repo, event.issueNumber, ['status:needs-human', 'status:loop-budget-exceeded']);
    }
    await persistV2(client, owner, repo, event.issueNumber, event, state,
      `🛑 Step **${stepDef.name}** timed out and the \`timeout\` transition would exceed the loop budget (\`${verdict.reason}\` on \`${verdict.edgeKey}\`).`);
    return true;
  }

  if (next.isBackward) {
    state.iterations = { ...(state.iterations ?? {}), [verdict.edgeKey]: verdict.nextEdgeIteration };
    state.currentIteration = verdict.nextEdgeIteration;
    state.currentEdgeKey = verdict.edgeKey;
  } else {
    state.currentIteration = 1;
    state.currentEdgeKey = null;
  }
  state.currentStep = next.to;
  state.status = 'running';

  await persistV2(client, owner, repo, event.issueNumber, event, state,
    `⏰ Step **${stepDef.name}** timed out after ${timeoutMinutes} minutes — transitioning to **${next.to}** via \`timeout\`.`);

  await advanceV2Pipeline({
    client,
    event: { ...event, type: 'orchestrator.timeout' },
    pipeline, state, owner, repo,
    runtimeRegistry, identities, env, clock,
  });
  return true;
}

/**
 * Keep the `status:awaiting-agent` label in step with the run status, so the scheduled
 * reconciler can find waiting issues with a single query. Best-effort: the audit channel is
 * authoritative and a label hiccup must never fail the run.
 */
async function syncAwaitingLabel(client, owner, repo, issueNumber, status) {
  try {
    if (status === 'awaiting-agent') {
      if (typeof client.addLabels === 'function') await client.addLabels(owner, repo, issueNumber, [AWAITING_LABEL]);
    } else if (typeof client.removeLabel === 'function') {
      await client.removeLabel(owner, repo, issueNumber, AWAITING_LABEL);
    }
  } catch (err) {
    console.warn(`[orchestrator] could not sync ${AWAITING_LABEL} label on #${issueNumber} (non-fatal): ${err.message}`);
  }
}

/** Workflow file the runtime adapters dispatch for an agent (mirrors runtimes/*.js). */
function agentWorkflowFile(agent, runtimeKind) {
  const slug = agent.replace(/-agent$/, '');
  return runtimeKind === 'claude' ? `agent-${slug}.yml` : `copilot-agent-${slug}.yml`;
}

/**
 * Find the workflow run the Orchestrator dispatched for this step: the oldest run of the agent's
 * workflow file, created at/after the dispatch, whose run-name ends in `#<issue>`.
 * Returns null when there is none (yet) or the API is unavailable.
 */
async function findAgentRun({ client, owner, repo, issueNumber, state, stepDef, runtimeRegistry }) {
  if (typeof client.listWorkflowRuns !== 'function') return null;
  const since = new Date(state.dispatchedAt ?? state.awaitingSince ?? state.updatedAt).getTime() - RUN_LOOKUP_SKEW_MS;
  if (!Number.isFinite(since)) return null;
  const kind = runtimeRegistry?.runtimes?.[state.runtime_used]?.kind;
  const workflow = agentWorkflowFile(stepDef.agent, kind);
  const created = `>=${new Date(since).toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
  const runs = await client.listWorkflowRuns(owner, repo, workflow, { created, event: 'workflow_dispatch' });
  const mine = runs
    .filter(r => new Date(r.created_at).getTime() >= since)
    .filter(r => issueNumberFromRunTitle(r.display_title ?? r.name) === issueNumber)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  return mine[0] ?? null;
}

/**
 * Scheduled sweep. Event delivery is not guaranteed (a finished agent run may never produce an
 * orchestrator run, and a silent agent produces no event at all), so every few minutes this looks
 * at each issue labelled `status:awaiting-agent` and settles it:
 *   1. the agent reported a result marker and its run has finished -> apply the outcome through the
 *      normal transition code;
 *   2. its run ended failure/cancelled/timed_out without reporting -> `runtime-error`;
 *   3. otherwise enforce the step's `timeout_minutes` (maybeTimeoutStep only ever ran on events).
 * Failures are isolated per issue so one bad run cannot starve the rest.
 */
export async function reconcileAwaitingRuns({
  client, event, pipelines, owner, repo, runtimeRegistry, identities, env, clock,
}) {
  if (typeof client.listIssuesByLabel !== 'function') {
    console.log('[orchestrator] reconcile: client cannot list issues by label — skipping');
    return { scanned: 0, settled: 0 };
  }
  const issues = await client.listIssuesByLabel(owner, repo, AWAITING_LABEL);
  let settled = 0;
  for (const issue of issues) {
    try {
      const done = await reconcileIssue({
        client, event: { ...event, issueNumber: issue.number, labels: [] }, pipelines, owner, repo,
        runtimeRegistry, identities, env, clock,
      });
      if (done) settled++;
    } catch (err) {
      console.error(`[orchestrator] reconcile #${issue.number} failed (continuing): ${err.message}`);
    }
  }
  console.log(`[orchestrator] reconcile: scanned ${issues.length} issue(s), settled ${settled}`);
  return { scanned: issues.length, settled };
}

/** @returns {Promise<boolean>} true when this call changed the run */
async function reconcileIssue({ client, event, pipelines, owner, repo, runtimeRegistry, identities, env, clock }) {
  const { issueNumber } = event;
  const state = await loadState(client, owner, repo, issueNumber, { trustedLogins: event.trustedLogins });

  // Label without an awaiting run (finished by an event, or labelled by hand): heal and move on.
  if (!state || state.status !== 'awaiting-agent') {
    await syncAwaitingLabel(client, owner, repo, issueNumber, state?.status ?? 'none');
    return false;
  }
  if (state.schemaVersion !== '2') return false;

  const pipeline = pipelines.find(p => p.name === state.pipelineName);
  const stepDef = pipeline?.steps.find(s => s.name === state.currentStep);
  if (!pipeline || !stepDef) return false;

  let run = null;
  try {
    run = await findAgentRun({ client, owner, repo, issueNumber, state, stepDef, runtimeRegistry });
  } catch (err) {
    console.warn(`[orchestrator] reconcile #${issueNumber}: run lookup failed (${err.message}); using markers/timeouts only`);
  }
  const runDone = run?.status === 'completed';
  // Give the event path first go at a run that just finished, so the two never both act.
  const runSettledAgo = runDone ? Date.now() - new Date(run.updated_at ?? run.created_at).getTime() : 0;
  const eventPathHadItsChance = runDone && runSettledAgo >= RECONCILE_EVENT_GRACE_MS;

  const reported = await findReportedOutcome({ client, owner, repo, issueNumber, state, stepDef, identities });
  if (reported) {
    // Applying while the agent's run is still going would let that run's later completion event be
    // misread against the next iteration, so wait for it. With no findable run at all, trust a
    // marker that has been sitting there past the grace period.
    const orphanOldEnough = !run && Date.now() - new Date(reported.at).getTime() >= MARKER_ORPHAN_GRACE_MS;
    if (eventPathHadItsChance || orphanOldEnough) {
      await applyStepOutcome({
        client, event, pipeline, state, stepDef,
        outcome: reported.outcome, summary: reported.summary,
        owner, repo, runtimeRegistry, identities, env, clock,
      });
      return true;
    }
    return false;
  }

  if (eventPathHadItsChance && FAILED_RUN_CONCLUSIONS.has(run.conclusion)) {
    await failStepWithRuntimeError({ client, owner, repo, event, state, stepDef, conclusion: run.conclusion });
    return true;
  }

  return await maybeTimeoutStep({
    client, event, pipeline, state, stepDef, owner, repo, identities, env, clock, runtimeRegistry,
  });
}

/**
 * Persist v2 state: append audit comment, then upsert the live-status comment.
 * The audit channel is authoritative; the live-status PATCH is best-effort.
 */
async function persistV2(client, owner, repo, issueNumber, event, state, auditMessage) {
  const enriched = {
    ...state,
    dedup_key: event._dedupKey ?? state.dedup_key ?? null,
  };
  await saveState(client, owner, repo, issueNumber, enriched, auditMessage);
  await syncAwaitingLabel(client, owner, repo, issueNumber, state.status);
  if (typeof client.updateComment === 'function') {
    const summary =
      `### Pipeline \`${state.pipelineName}\` — run \`${state.runId}\`\n\n` +
      `- **Step:** \`${state.currentStep}\`\n` +
      `- **Iteration:** ${state.currentIteration}\n` +
      `- **Runtime:** \`${state.runtime_used ?? '—'}\`\n` +
      `- **Status:** \`${state.status}\`\n` +
      (state.outcome ? `- **Last outcome:** \`${state.outcome}\`\n` : '');
    try {
      await upsertLiveStatus(client, owner, repo, issueNumber, state.runId, summary, { trustedLogins: event.trustedLogins });
    } catch (err) {
      console.warn(`[orchestrator] live-status upsert failed (non-fatal): ${err.message}`);
    }
  }

  // Dashboard broadcast payload — write to /tmp for the GHA workflow
  // to forward (FR-021, US-9). Includes loop iteration + runtime per step.
  await writeDashboardPayload(state).catch(() => { /* non-fatal */ });
}

async function writeDashboardPayload(state) {
  if (typeof globalThis.__APM_TEST_NO_FS === 'boolean' && globalThis.__APM_TEST_NO_FS) return;
  try {
    const { writeFile } = await import('fs/promises');
    await writeFile('/tmp/apm-pipeline-event.json', JSON.stringify({
      runId: state.runId,
      pipelineName: state.pipelineName,
      status: state.status,
      step: state.currentStep,
      iteration: state.currentIteration,
      edgeKey: state.currentEdgeKey ?? null,
      runtime: state.runtime_used ?? null,
      outcome: state.outcome ?? null,
    }), 'utf8');
  } catch { /* non-fatal */ }
}

function now() {
  return new Date().toISOString();
}

// ─── CLI entry point (invoked by GHA workflow) ────────────────────────────────

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repoFull = process.env.GITHUB_REPOSITORY ?? '';
  const [owner, repo] = repoFull.split('/');
  const eventName = process.env.GITHUB_EVENT_NAME ?? '';
  const eventPath = process.env.GITHUB_EVENT_PATH ?? '';

  if (!token || !owner || !repo) {
    console.error('[orchestrator] Missing GITHUB_TOKEN or GITHUB_REPOSITORY');
    process.exit(1);
  }

  let rawEvent = {};
  if (eventPath && existsSync(eventPath)) {
    rawEvent = JSON.parse(await readFile(eventPath, 'utf8'));
  }

  const client = createGitHubClient(token);

  const event = eventName === 'workflow_dispatch'
    ? await normaliseDispatchEvent({ client, owner, repo, payload: rawEvent })
    : normaliseEvent(eventName, rawEvent);
  if (!event) {
    console.log(`[orchestrator] Unsupported event type: ${eventName} — skipping`);
    return;
  }

  let aiTool = 'copilot';
  const projectConfigPath = path.join(process.cwd(), '.apm-project.json');
  if (existsSync(projectConfigPath)) {
    try {
      const cfg = JSON.parse(await readFile(projectConfigPath, 'utf8'));
      if (cfg.aiTool) aiTool = cfg.aiTool;
    } catch { /* use default */ }
  }

  const pipelinesDir = path.join(process.cwd(), 'src', 'pipelines');
  if (!existsSync(pipelinesDir)) {
    const legacyDir = path.join(process.cwd(), '.apm', 'pipelines');
    if (existsSync(legacyDir)) {
      console.error(
        '[orchestrator] ERROR: Found legacy .apm/pipelines/ but src/pipelines/ does not exist. ' +
        'Run the migration steps in docs/MIGRATION.md (section "Upgrading from .apm/ layout to src/ layout") ' +
        'to move your pipeline configs to src/pipelines/.'
      );
    } else {
      console.error(
        '[orchestrator] ERROR: Pipeline directory src/pipelines/ not found. ' +
        'Run init.sh to initialise the project, or create src/pipelines/ manually.'
      );
    }
  }
  const { valid: pipelines, errors } = await loadPipelines(pipelinesDir);
  for (const err of errors) {
    console.error(`[orchestrator] Pipeline validation error: ${err.file} — ${err.message}`);
  }

  // ── Load v2 registries (FR-007, FR-008, FR-013) ──────────────────────
  // Required so that v2 pipelines can resolve `step.runtime` and apm-msg
  // identity validation can run. Missing files are tolerated (v1-only repo).
  const runtimeReg = await loadRuntimeRegistry(process.cwd());
  for (const err of runtimeReg.errors) {
    console.error(`[orchestrator] Runtime registry error: ${err.code} — ${err.message}`);
  }
  const runtimeRegistry = runtimeReg.found
    ? {
        runtimes: runtimeReg.runtimes,
        default_runtime: runtimeReg.default_runtime,
        agent_defaults: runtimeReg.agent_defaults,
      }
    : null;

  const identityReg = await loadIdentities(process.cwd());
  for (const err of identityReg.errors) {
    console.error(`[orchestrator] Identity registry error: ${err.code ?? 'INVALID'} — ${err.message}`);
  }
  const identities = identityReg.found ? identityReg.byLogin : null;
  const orchestratorLogins = identityReg.orchestratorLogins;

  await runOrchestrator({
    client, event, pipelines, owner, repo, aiTool,
    runtimeRegistry, identities, orchestratorLogins,
    env: process.env,
  });
  await broadcastToDashboard(event.issueNumber, owner, repo, client, orchestratorLogins);
}

async function broadcastToDashboard(issueNumber, owner, repo, client, orchestratorLogins) {
  const webhookUrl = process.env.DASHBOARD_WEBHOOK_URL;
  if (!webhookUrl || !issueNumber) return;
  try {
    const state = await loadState(client, owner, repo, issueNumber, { trustedLogins: buildTrustedSet(orchestratorLogins) });
    if (!state) return;
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    });
    if (!res.ok) console.warn(`[orchestrator] Dashboard webhook returned ${res.status}`);
  } catch (err) {
    console.warn(`[orchestrator] Dashboard broadcast failed: ${err.message}`);
  }
}

/**
 * Turn a `workflow_dispatch` payload into a synthetic `issues.labeled` event.
 *
 * Why this exists: labels applied with GITHUB_TOKEN (e.g. the Triage Agent adding
 * `triaged`) never emit `issues.labeled` workflow runs, so the router would never
 * see the `triaged` + `type:*` label set. `workflow_dispatch` is the one event
 * GITHUB_TOKEN may trigger, so the Triage Agent dispatches the orchestrator with
 * an `issue_number` input. The dispatch payload carries no issue data, so labels
 * are re-read from the live issue and routed exactly like a human-applied label.
 *
 * Returns null (event skipped) when the input is missing/invalid or the target
 * is a pull request.
 */
export async function normaliseDispatchEvent({ client, owner, repo, payload }) {
  const raw = String(payload?.inputs?.issue_number ?? '').trim();
  if (!/^[1-9]\d*$/.test(raw)) {
    console.error(`[orchestrator] workflow_dispatch requires a numeric issue_number input (got '${raw}')`);
    return null;
  }
  const issueNumber = Number(raw);
  const issue = await client.getIssue(owner, repo, issueNumber);
  if (issue.pull_request) {
    console.log(`[orchestrator] #${issueNumber} is a pull request — dispatch routing applies to issues only`);
    return null;
  }
  const labels = (issue.labels ?? []).map(l => (typeof l === 'string' ? l : l.name));
  return {
    type: 'issues.labeled',
    labels,
    issueNumber,
    ref: payload?.repository?.default_branch ?? payload?.ref?.replace(/^refs\/heads\//, '') ?? 'main',
  };
}

/**
 * workflow_run payloads carry no inputs, so agent workflows put the issue number in their
 * `run-name` ("Developer Agent (Copilot) #376"); `display_title` is that string (#378).
 */
export function issueNumberFromRunTitle(title) {
  const m = typeof title === 'string' ? title.match(/#(\d+)\s*$/) : null;
  return m ? Number(m[1]) : null;
}

export function normaliseEvent(eventName, payload) {
  const issue = payload.issue ?? payload.pull_request;
  const issueNumber = issue?.number ?? payload.number;
  const labels = (issue?.labels ?? []).map(l => (typeof l === 'string' ? l : l.name));
  const ref = payload.repository?.default_branch ?? 'main';

  switch (eventName) {
    case 'issues':
      return { type: `issues.${payload.action}`, labels, issueNumber, ref };
    case 'pull_request':
      return { type: `pull_request.${payload.action}`, labels, issueNumber, ref };
    case 'issue_comment':
      return {
        type: `issue_comment.${payload.action}`,
        labels,
        issueNumber,
        ref,
        comment: payload.comment
          ? { body: payload.comment.body, user: payload.comment.user?.login ?? '' }
          : undefined,
      };
    case 'workflow_run':
      return {
        type: `workflow_run.${payload.action}`,
        labels,
        // workflow_run carries no issue number in the event itself.
        // The orchestrator passes it as a workflow_dispatch input so the
        // agent workflow has context; recover it from there.
        issueNumber: issueNumberFromRunTitle(payload.workflow_run?.display_title)
          || Number(payload.workflow_run?.inputs?.issue_number) || issueNumber || null,
        ref,
        workflowName: payload.workflow_run?.name ?? null,
        workflowPath: payload.workflow_run?.path ?? null,
        workflowConclusion: payload.workflow_run?.conclusion ?? null,
        workflowCreatedAt: payload.workflow_run?.created_at ?? null,
      };
    case 'schedule':
      return {
        type: 'schedule.reconcile',
        labels: [],
        issueNumber: null,
        ref: payload.repository?.default_branch ?? process.env.GITHUB_REF_NAME ?? 'main',
      };
    default:
      return null;
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  main().catch(err => {
    console.error('[orchestrator] Fatal error:', err);
    process.exit(1);
  });
}
