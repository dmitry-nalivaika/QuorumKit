/**
 * timeline-reconstructor.js
 * Rebuild a deterministic run timeline from the audit-channel comments alone
 * (FR-022). Used for the dashboard, debugging, and test assertions.
 *
 * Input:  list of GitHub comment objects (`{ body, created_at }`) on an issue.
 * Output: { runId, pipelineName, status, steps: [...], finalOutcome, latest }
 *
 * Only comments authored by the trusted orchestrator login set are read (FR-483-032).
 * `latest` is the newest valid audit payload, or null.
 *
 * Each entry in `steps` reflects one transition from the audit channel:
 *   { at, step, agent?, runtime?, outcome?, iteration?, edgeKey?, dedup_key? }
 * plus optional enrichment (null when absent, FR-483-006):
 *   { started_at, agent_run_url, artifacts, gate, iterations, totalSteps }
 *
 * The reconstructor is order-preserving and tolerates missing fields (older
 * v1 audit payloads have no `runtime_used` or `iterations`).
 */

import { STATE_TAG, parseStateBody } from './state-manager.js';
import { trustedComments } from './trusted-authors.js';

/**
 * @param {Array<{body: string, created_at: string, user?: {login: string}}>} comments
 * @param {{ trustedLogins?: Set<string> }} [opts]
 * @returns {{
 *   runId: string|null,
 *   pipelineName: string|null,
 *   status: string|null,
 *   steps: Array<object>,
 *   finalOutcome: string|null,
 *   latest: object|null
 * }}
 */
export function reconstructTimeline(comments, opts = {}) {
  const audit = trustedComments(comments, opts.trustedLogins)
    .filter(c => c?.body && c.body.includes(STATE_TAG))
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

  let runId = null;
  let pipelineName = null;
  let status = null;
  let latest = null;
  const steps = [];

  for (const c of audit) {
    const state = parseStateBody(c.body);
    if (!state) continue;
    latest = state;
    runId = state.runId ?? runId;
    pipelineName = state.pipelineName ?? pipelineName;
    status = state.status ?? status;

    const idx = (state.currentStepIndex != null && state.steps?.[state.currentStepIndex]) || null;
    const stepName = state.currentStep ?? idx?.name ?? null;

    steps.push({
      at: c.created_at,
      step: stepName,
      agent: state.currentAgent ?? null,
      runtime: state.runtime_used ?? null,
      outcome: state.outcome ?? null,
      iteration: state.currentIteration ?? null,
      edgeKey: state.currentEdgeKey ?? null,
      dedup_key: state.dedup_key ?? null,
      runtime_retries: state.runtime_retries ?? null,
      status: state.status ?? null,
      started_at: state.started_at ?? null,
      agent_run_url: state.agent_run_url ?? null,
      artifacts: state.artifacts ?? null,
      gate: state.gate ?? null,
      iterations: state.iterations ?? null,
      totalSteps: state.totalSteps ?? null,
    });
  }

  return {
    runId,
    pipelineName,
    status,
    steps,
    finalOutcome: steps.length > 0 ? steps[steps.length - 1].outcome ?? null : null,
    latest,
  };
}
