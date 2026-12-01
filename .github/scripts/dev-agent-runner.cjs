#!/usr/bin/env node
/**
 * dev-agent-runner.cjs
 * ─────────────────────────────────────────────────────────────────────────────
 * Shared agentic runner for the Developer Agent.
 *
 * Invoked from:
 *   • .github/workflows/copilot-agent-dev.yml  (RUNTIME_KIND=copilot)
 *   • .github/workflows/agent-dev.yml          (RUNTIME_KIND=claude)
 *
 * Reads the same manifests used by manually-invoked agents, so behaviour is
 * identical regardless of trigger source:
 *   • .github/agents/developer-agent.md
 *   • .github/instructions/dev-agent.instructions.md
 *   • .specify/memory/constitution.md
 *
 * Tool surface (passed to the LLM as agentic tools):
 *   read_file, list_directory, write_file, replace_in_file, run_command,
 *   git_commit, open_pull_request, post_issue_comment, signal_outcome
 *
 * Required env:
 *   RUNTIME_KIND        — 'copilot' | 'claude'
 *   GITHUB_TOKEN        — repo token (used for GitHub API + GitHub Models)
 *   GITHUB_REPOSITORY   — 'owner/repo' (provided by GHA)
 *   ISSUE_NUMBER        — issue or PR number triggering this agent
 *
 * Optional env:
 *   ANTHROPIC_API_KEY   — required when RUNTIME_KIND=claude
 *   RUN_ID              — orchestrator run id (apm-msg context)
 *   STEP                — pipeline step name (default 'dev')
 *   ITERATION           — pipeline iteration (default '1')
 *   RUNTIME_NAME        — the named runtime entry from src/runtimes.yml
 *   MAX_ITERATIONS      — agentic loop cap (default 20)
 *   RUNTIME_ENDPOINT     — Azure OpenAI / Azure AI Foundry endpoint override
 *                          for RUNTIME_KIND=copilot (ADR-332); routes the
 *                          chat/completions call there instead of GitHub
 *                          Models when set. No silent fallback: an
 *                          unreachable/misconfigured endpoint fails loudly.
 *   RUNTIME_MODEL        — model/deployment name to send (ADR-332)
 *   RUNTIME_API_VERSION  — Azure OpenAI api-version query param (ADR-332)
 *   RUNTIME_CREDENTIAL   — resolved API key for RUNTIME_ENDPOINT (ADR-332)
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

const https = require('https');
const fs    = require('fs');
const path  = require('path');
const { execSync } = require('child_process');

// ─── Configuration ──────────────────────────────────────────────────────────
const RUNTIME_KIND   = (process.env.RUNTIME_KIND || 'copilot').toLowerCase();
const ISSUE_NUMBER   = Number(process.env.ISSUE_NUMBER);
const [OWNER, REPO]  = (process.env.GITHUB_REPOSITORY || '/').split('/');
const RUN_ID         = process.env.RUN_ID || '';
const STEP           = process.env.STEP   || 'dev';
const ITERATION      = process.env.ITERATION || '1';
const RUNTIME_NAME   = process.env.RUNTIME_NAME || '';
const MAX_ITERATIONS = Number(process.env.MAX_ITERATIONS || 20);
const CLAUDE_MODEL   = process.env.CLAUDE_MODEL || 'claude-opus-4-5';
const DEV_SMOKE_TEST = process.env.QUORUMKIT_DEV_SMOKE === '1';

if (!DEV_SMOKE_TEST && (!ISSUE_NUMBER || !OWNER || !REPO || !process.env.GITHUB_TOKEN)) {
  if (require.main === module) {
    console.error('FATAL: required env vars missing (GITHUB_TOKEN, GITHUB_REPOSITORY, ISSUE_NUMBER).');
    process.exit(2);
  }
}
if (!['copilot', 'claude'].includes(RUNTIME_KIND)) {
  if (require.main === module) {
    console.error(`FATAL: unsupported RUNTIME_KIND "${RUNTIME_KIND}" (allowed: copilot, claude).`);
    process.exit(2);
  }
}
if (RUNTIME_KIND === 'claude' && !process.env.ANTHROPIC_API_KEY) {
  if (require.main === module) {
    console.error('FATAL: RUNTIME_KIND=claude requires ANTHROPIC_API_KEY.');
    process.exit(2);
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────
function readSafe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

// SEC-CRIT-002 (Security Agent review, PR #334): RUNTIME_ENDPOINT can be an
// attacker-influenced workflow_dispatch input if this workflow is invoked
// directly (bypassing the Orchestrator). Restrict it to known Azure OpenAI /
// Azure AI Foundry hostnames so it cannot be used as an SSRF primitive.
const ALLOWED_RUNTIME_ENDPOINT_HOST_SUFFIXES = ['.openai.azure.com', '.cognitiveservices.azure.com', '.services.ai.azure.com'];
function isAllowedRuntimeEndpoint(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' &&
      ALLOWED_RUNTIME_ENDPOINT_HOST_SUFFIXES.some(suffix => u.hostname.toLowerCase().endsWith(suffix));
  } catch {
    return false;
  }
}

// SEC-HIGH-001 (Security re-review, PR #334): a host-suffix allowlist alone
// doesn't bind the endpoint to the maintainer's own resource — anyone can
// provision an Azure resource under the same public suffix. Reject any
// endpoint that isn't one of the maintainer-reviewed entries committed to
// src/runtimes.yml, so an attacker-provisioned resource is never reachable
// even when RUNTIME_ENDPOINT is supplied directly via workflow_dispatch.
function getDeclaredRuntimeEndpoints() {
  return new Set(
    [...readSafe('src/runtimes.yml').matchAll(/^\s+endpoint:\s*(\S+)\s*$/gm)].map(m => m[1])
  );
}

function exec(cmd, opts = {}) {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: 'pipe', timeout: 120_000, ...opts }).trim();
  } catch (e) {
    return `ERROR: ${(e.stderr || e.stdout || e.message || '').toString().slice(0, 4000)}`;
  }
}

function httpsRequest({ hostname, path, method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, path, method, headers }, res => {
      let buf = '';
      res.on('data', d => buf += d);
      res.on('end', () => resolve({ status: res.statusCode, body: buf }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function ghApi(pathname, { method = 'GET', body = null } = {}) {
  const payload = body ? JSON.stringify(body) : null;
  const res = await httpsRequest({
    hostname: 'api.github.com',
    path: pathname,
    method,
    headers: {
      Authorization: 'Bearer ' + process.env.GITHUB_TOKEN,
      'User-Agent': 'QuorumKit-DevAgent/1.0',
      Accept: 'application/vnd.github+json',
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
    },
    body: payload,
  });
  try { return { status: res.status, data: JSON.parse(res.body || '{}') }; }
  catch { return { status: res.status, data: { _raw: res.body } }; }
}

// ─── Manifest loading (single source of truth) ──────────────────────────────
const manifests = {
  agent:        readSafe('.github/agents/developer-agent.md'),
  skill:        readSafe('.github/instructions/dev-agent.instructions.md'),
  constitution: readSafe('.specify/memory/constitution.md'),
};

// ─── Footprints (posted by the runner, never by the model) ──────────────────
// The manifest asks the agent to post `agent-start|complete|fail` comments with `gh issue comment`
// through run_command. That goes through /bin/sh, where every unescaped backtick in the body
// (`developer-agent`, `agent-start`, the ```apm-msg fence) is command substitution and expands to
// nothing, so the stamps came out with empty fields and no apm-msg block. The runner knows every
// value, so it posts them directly through the REST API, where there is no shell.
const agentReport = require('./agent-report.cjs');
const modelPricing = require('./model-pricing.cjs');

// Token usage accumulated across every LLM call in this run (#335). Reported in the apm-msg block
// of the final footprint; omitted when the provider returned no counts (FR-005).
const usageTotals = { model: '', prompt: 0, completion: 0, seen: false };

/** Add one API response's token counts (chat, Responses or Anthropic shape). Never throws. */
function recordUsage(model, response) {
  try {
    const t = modelPricing.tokensFromResponse(response);
    if (!t) return;
    usageTotals.model = model;
    usageTotals.prompt += t.promptTokens;
    usageTotals.completion += t.completionTokens;
    usageTotals.seen = true;
  } catch { /* usage must never fail a run */ }
}

/** The `usage` object for the footprint, or undefined when nothing was reported. */
function currentUsage() {
  if (!usageTotals.seen) return undefined;
  return modelPricing.computeUsage({
    runtime: RUNTIME_NAME || RUNTIME_KIND,
    model: usageTotals.model,
    promptTokens: usageTotals.prompt,
    completionTokens: usageTotals.completion,
    pricing: modelPricing.loadPricing(process.cwd()).pricing,
  });
}

function currentBranch() {
  const b = exec('git rev-parse --abbrev-ref HEAD');
  return b && !b.startsWith('ERROR:') && b !== 'HEAD' ? b : '';
}

// One builder for every agent (agent-report.cjs): the dev runner, the inline workflows and local
// agents all produce the same footprint, apm-msg block and result marker.
function buildFootprint(kind, { prNumber = null, ...details } = {}) {
  return agentReport.buildFootprint(kind, {
    pr: prNumber,
    agent: 'dev',
    issue: ISSUE_NUMBER,
    runId: RUN_ID,
    step: STEP,
    iteration: ITERATION,
    runtime: RUNTIME_NAME || RUNTIME_KIND,
    usage: currentUsage(),
    ...details,
  });
}

async function postFootprint(kind, { prNumber = null, ...details } = {}) {
  try {
    const body = buildFootprint(kind, { branch: currentBranch(), prNumber, ...details });
    const r = await ghApi(`/repos/${OWNER}/${REPO}/issues/${ISSUE_NUMBER}/comments`, {
      method: 'POST', body: { body },
    });
    if (r.status < 200 || r.status >= 300) {
      console.warn(`[runner] footprint '${kind}' not posted: HTTP ${r.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[runner] footprint '${kind}' not posted: ${err.message}`);
    return false;
  }
}

/** Remove the manifest sections that tell the model to post footprints itself (see above). */
const stripFootprintInstructions = agentReport.stripFootprintInstructions;

// Results the Developer Agent may report (#377, FR-029). `spec_gap` is how a missing spec reaches
// the BA step: the bug-fix and feature pipelines route dev + spec_gap to ba, whereas blocker and
// needs-human route back to dev. Keep in sync with the "call signal_outcome with one of" prompt line.
const SIGNAL_OUTCOMES = ['success', 'fail', 'needs-human', 'blocker', 'spec_gap'];

// ─── Tool definitions (shared shape; runtimes adapt to API differences) ─────
const toolDefs = [
  {
    name: 'read_file',
    description: 'Read the contents of a file in the repository.',
    schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'list_directory',
    description: 'List files and directories at a given path.',
    schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'write_file',
    description: 'Write or create a file in the repository (sandboxed to repo root). ' +
      'For EDITS to existing files use replace_in_file instead. ' +
      'Pass force=true only when intentionally replacing the entire file.',
    schema: {
      type: 'object',
      properties: {
        path:    { type: 'string' },
        content: { type: 'string' },
        force:   { type: 'boolean', description: 'Bypass size-shrink guard for intentional full rewrites.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'replace_in_file',
    description: 'Make a targeted edit to an existing file by replacing exactly one occurrence of old_str with new_str. ' +
      'Include 3–5 lines of context around the change so old_str uniquely matches. ' +
      'Fails if old_str is not found or matches more than once.',
    schema: {
      type: 'object',
      properties: {
        path:    { type: 'string' },
        old_str: { type: 'string', description: 'Exact text to replace — must match exactly once.' },
        new_str: { type: 'string', description: 'Replacement text.' },
      },
      required: ['path', 'old_str', 'new_str'],
    },
  },
  {
    name: 'run_command',
    description: 'Run a shell command (e.g. npm test, npm run lint). Returns stdout+stderr. Optionally pass `cwd` (repo-relative path) to run from a sub-package directory; defaults to repo root.',
    schema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd:     { type: 'string', description: 'Optional repo-relative working directory.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'git_commit',
    description: 'Stage all changes and create a git commit on the current branch.',
    schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  },
  {
    name: 'open_pull_request',
    description: 'Push the current branch and open a pull request.',
    schema: {
      type: 'object',
      properties: { branch: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' } },
      required: ['branch', 'title', 'body'],
    },
  },
  {
    name: 'post_issue_comment',
    description: 'Post a regular markdown comment on the source issue.',
    schema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] },
  },
  {
    name: 'signal_outcome',
    description: 'Signal the final outcome to the orchestrator and end the agent loop. Call it exactly once. ' +
      'Use spec_gap when specs/NNN-*/spec.md for the issue is missing or too incomplete to implement ' +
      '(the Orchestrator routes it to the BA Agent); blocker and needs-human are routed back to you.',
    schema: {
      type: 'object',
      properties: {
        outcome: { type: 'string', enum: SIGNAL_OUTCOMES },
        summary: { type: 'string' },
        pr_url:  { type: 'string' },
      },
      required: ['outcome', 'summary'],
    },
  },
];

// ─── Tool executor ──────────────────────────────────────────────────────────
let prUrl = '';
let finalOutcome = null; // populated by signal_outcome
const repoRoot = process.cwd();

async function executeTool(name, input) {
  switch (name) {
    case 'read_file': {
      const content = readSafe(input.path);
      return content || `(file not found or empty: ${input.path})`;
    }
    case 'list_directory': {
      return exec(`ls -la "${input.path}"`);
    }
    case 'write_file': {
      const resolved = path.resolve(input.path);
      if (!resolved.startsWith(repoRoot + path.sep) && resolved !== repoRoot) {
        return `ERROR: path outside repo root rejected: ${input.path}`;
      }
      // Size-shrink guard: refuse if new content is < 50% of existing file
      if (!input.force && fs.existsSync(resolved)) {
        const existingSize = fs.statSync(resolved).size;
        const newSize = Buffer.byteLength(input.content, 'utf8');
        if (existingSize > 0 && newSize < existingSize * 0.5) {
          return `ERROR: write_file would shrink ${input.path} from ${existingSize} bytes to ${newSize} bytes (>50% reduction); use replace_in_file for edits or pass force=true to truncate intentionally.`;
        }
      }
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, input.content, 'utf8');
      return `Wrote ${input.path} (${input.content.length} bytes)`;
    }
    case 'replace_in_file': {
      const resolved = path.resolve(input.path);
      if (!resolved.startsWith(repoRoot + path.sep) && resolved !== repoRoot) {
        return `ERROR: path outside repo root rejected: ${input.path}`;
      }
      if (!fs.existsSync(resolved)) {
        return `ERROR: replace_in_file: file not found: ${input.path}`;
      }
      const original = fs.readFileSync(resolved, 'utf8');
      const occurrences = original.split(input.old_str).length - 1;
      if (occurrences === 0) {
        return `ERROR: old_str not found in ${input.path}`;
      }
      if (occurrences > 1) {
        return `ERROR: ambiguous match — old_str appears ${occurrences} times in ${input.path}; include more context`;
      }
      // Use function form to prevent $& / $1 / $' replacement-pattern interpretation
      const updated = original.replace(input.old_str, () => input.new_str);
      fs.writeFileSync(resolved, updated, 'utf8');
      return `Replaced 1 occurrence in ${input.path}`;
    }
    case 'run_command': {
      const blocked = /(rm\s+-rf\s+\/|drop\s+table|format\s+c:|mkfs|:\s*\(\)\s*\{)/i;
      if (blocked.test(input.command)) return 'ERROR: command blocked by safety guard.';
      // FR-030: one result per run. The manifest shows `agent-report.cjs complete --outcome spec_gap`
      // for local runs; here the runner owns reporting, and a hand-posted report followed by
      // signal_outcome would leave two markers (the Orchestrator acts on the newest one).
      if (/agent-report\.cjs\s+(?:start|complete|fail)\b/.test(input.command)) {
        return 'ERROR: do not post footprints or results by hand in this run. Report your result by calling signal_outcome (use outcome "spec_gap" for a missing spec).';
      }
      let runCwd = repoRoot;
      if (input.cwd) {
        const resolved = path.resolve(input.cwd);
        if (!resolved.startsWith(repoRoot + path.sep) && resolved !== repoRoot) {
          return `ERROR: cwd outside repo root rejected: ${input.cwd}`;
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          return `ERROR: cwd does not exist or is not a directory: ${input.cwd}`;
        }
        runCwd = resolved;
      }
      return exec(input.command, { cwd: runCwd });
    }
    case 'git_commit': {
      exec('git add -A');
      return exec(`git commit -m ${JSON.stringify(input.message)} --allow-empty`);
    }
    case 'open_pull_request': {
      const branch = input.branch.replace(/[^a-zA-Z0-9/_-]/g, '-');
      exec(`git checkout -b "${branch}" 2>/dev/null || git checkout "${branch}"`);
      exec('git add -A');
      exec(`git commit -m ${JSON.stringify('chore(dev-agent): apply changes')} --allow-empty`);
      const pushOut = exec(`git push origin "${branch}" --force-with-lease`);
      if (pushOut.startsWith('ERROR:')) return `push failed: ${pushOut}`;

      const body = `${input.body}\n\nCloses #${ISSUE_NUMBER}`;
      const ghOut = exec(
        `gh pr create --title ${JSON.stringify(input.title)} --body ${JSON.stringify(body)} --head "${branch}" --base main`
      );
      if (!ghOut.startsWith('ERROR:')) {
        prUrl = ghOut;
        const m = ghOut.match(/\/pull\/(\d+)/);
        if (m) exec(`gh pr edit ${m[1]} --add-label "agent:reviewer"`);
        return `PR opened: ${ghOut}`;
      }
      // Fallback to REST API
      const pr = await ghApi(`/repos/${OWNER}/${REPO}/pulls`, {
        method: 'POST',
        body: { title: input.title, body, head: branch, base: 'main' },
      });
      if (pr.status >= 200 && pr.status < 300) {
        prUrl = pr.data.html_url || '';
        if (pr.data.number) {
          await ghApi(`/repos/${OWNER}/${REPO}/issues/${pr.data.number}/labels`, {
            method: 'POST', body: { labels: ['agent:reviewer'] },
          });
        }
        return `PR opened (REST): ${prUrl}`;
      }
      return `ERROR: PR creation failed (gh CLI: ${ghOut}; REST status ${pr.status}: ${JSON.stringify(pr.data).slice(0, 300)})`;
    }
    case 'post_issue_comment': {
      const r = await ghApi(`/repos/${OWNER}/${REPO}/issues/${ISSUE_NUMBER}/comments`, {
        method: 'POST', body: { body: input.body },
      });
      return r.status >= 200 && r.status < 300 ? 'Comment posted.' : `ERROR: ${r.status}`;
    }
    case 'signal_outcome': {
      if (!SIGNAL_OUTCOMES.includes(input.outcome)) {
        return `ERROR: unknown outcome "${input.outcome}" (allowed: ${SIGNAL_OUTCOMES.join(', ')}).`;
      }
      // FR-030: exactly one reported result per run.
      if (finalOutcome !== null) {
        return `ERROR: outcome already signalled (${finalOutcome}); a run reports exactly one result.`;
      }
      finalOutcome = input.outcome;
      if (DEV_SMOKE_TEST) {
        return `Outcome ${input.outcome} signalled.`;
      }
      const finalPr = input.pr_url || prUrl;
      const prRef = (finalPr || '').match(/\/pull\/(\d+)/);
      // One message: footprint + apm-msg + the result marker the Orchestrator acts on.
      const ok = await postFootprint(input.outcome === 'success' ? 'complete' : 'fail', {
        outcome: input.outcome,
        summary: finalPr ? `${input.summary} PR: ${finalPr}` : input.summary,
        prNumber: prRef ? prRef[1] : null,
        nextAction: input.outcome === 'success' ? 'QA Agent review requested' : '',
      });
      return ok ? `Outcome ${input.outcome} signalled.` : 'ERROR: could not post the outcome comment';
    }
    default:
      return `Unknown tool: ${name}`;
  }
}

// ─── Repo topology detection (give the model the layout) ────────────────────
function detectRepoTopology() {
  const lines = [];
  // Detect Node package roots up to 2 levels deep, skipping noise dirs.
  const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', '.github', 'coverage']);
  const pkgRoots = [];
  function scan(dir, depth) {
    if (depth > 2) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some(e => e.isFile() && e.name === 'package.json')) {
      const rel = path.relative(repoRoot, dir) || '.';
      pkgRoots.push(rel);
    }
    for (const e of entries) {
      if (e.isDirectory() && !skipDirs.has(e.name) && !e.name.startsWith('.')) {
        scan(path.join(dir, e.name), depth + 1);
      }
    }
  }
  scan(repoRoot, 0);
  if (pkgRoots.length > 0) {
    lines.push(`Node package roots (run \`npm test\`/\`npm install\` from these dirs via \`run_command\` with \`cwd\`):`);
    for (const r of pkgRoots) lines.push(`  - ${r}`);
  } else {
    lines.push('No package.json found at repo root or top-level subdirectories.');
  }
  // Other manifests
  for (const f of ['pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle']) {
    if (fs.existsSync(path.join(repoRoot, f))) lines.push(`Build manifest at repo root: ${f}`);
  }
  return lines.join('\n');
}

// ─── System prompt (built from manifests) ───────────────────────────────────
function buildSystemPrompt() {
  const topology = detectRepoTopology();
  return [
    manifests.agent        && `## Developer Agent Manifest\n${stripFootprintInstructions(manifests.agent)}`,
    manifests.skill        && `## Activation Skill\n${manifests.skill}`,
    manifests.constitution && `## Project Constitution\n${manifests.constitution}`,
    `## Runtime Context`,
    `You are running inside a GitHub Actions workflow. The repository is checked out`,
    `at the current working directory with full read/write access. You have tools to`,
    `read/write files, run commands, commit, push branches, and open pull requests.`,
    ``,
    `## Repository Topology`,
    topology,
    ``,
    `Use \`run_command\` with the \`cwd\` field to run commands from a sub-package`,
    `directory (e.g. \`{ "command": "npm test", "cwd": "engine" }\`). Do NOT assume`,
    `there is a \`package.json\` at the repo root; check the topology above.`,
    ``,
    `Branch naming: zero-pad the issue number to 3 digits (e.g. issue 78 -> "078-short-slug").`,
    `MUST NOT commit to \`main\`. MUST NOT open a PR while tests are failing.`,
    ``,
    `## Footprints and shell safety`,
    `The runner posts the agent-start / agent-complete / agent-fail footprint comments for you.`,
    `Do NOT post them yourself. Report your result only by calling \`signal_outcome\`.`,
    `\`run_command\` runs through /bin/sh: never put backticks or \`$(...)\` in a command, they are`,
    `executed as command substitution. To comment on the issue use the \`post_issue_comment\` tool, not \`gh issue comment\`.`,
    `Ignore any manifest instruction to run \`agent-report.cjs\`: in this run \`signal_outcome\` is the only way to report,`,
    `and a run reports exactly one result.`,
    ``,
    `## Missing spec`,
    `Before planning or writing code, check that \`specs/NNN-*/spec.md\` exists for this issue (NNN = issue number,`,
    `zero-padded to 3 digits) and is complete enough to implement. If it is missing, report the missing spec by calling`,
    `\`signal_outcome(outcome="spec_gap")\` with a one-sentence summary, not \`blocker\` or \`needs-human\`: only`,
    `\`spec_gap\` is routed to the BA Agent, which writes specs. You MUST NOT author, draft or skip the spec`,
    `yourself, for any issue type including bugs.`,
    ``,
    `## Working strategy — minimum viable change`,
    `Always prefer the **smallest diff that resolves the issue**. Before writing any`,
    `code, ask yourself: "what is the minimum file change that satisfies the`,
    `acceptance criteria?" For trivial fixes (e.g. updating a constant, fixing a`,
    `typo, bumping a version string) the answer is usually a single line edit.`,
    ``,
    `## File editing rules`,
    `- **ALWAYS use \`replace_in_file\` to edit existing files.** Supply 3–5 lines of`,
    `  surrounding context in \`old_str\` so it matches exactly once.`,
    `- **NEVER use \`write_file\` to make a small change to a large file.** You will`,
    `  hallucinate the content you did not change, causing destructive truncation.`,
    `- Reserve \`write_file\` for creating brand-new files only (no prior content).`,
    `  For legitimate full rewrites, pass \`force: true\` to override the safety guard.`,
    ``,
    `## Tests`,
    `Follow TDD when the change requires new logic. **Skip writing a new test** when:`,
    `  - the fix is a single-line constant/version/literal update, AND`,
    `  - the acceptance criteria can be verified by reading the changed file.`,
    `When tests ARE needed, **use the existing test infrastructure**:`,
    `  - run the project's existing test runner (check the package roots above for`,
    `    a \`scripts.test\` entry first via \`read_file\`),`,
    `  - add new test files alongside existing ones in the same package,`,
    `  - **NEVER** create a new \`package.json\`, install new test frameworks, or`,
    `    overwrite an existing \`package.json\` to add a \`test\` script. If a`,
    `    sub-package has no test runner, run tests from a sibling package that`,
    `    does, or skip the test (per the rule above for trivial fixes).`,
    ``,
    `If a command fails because of missing files in the wrong directory, retry`,
    `from a different cwd rather than signalling blocker.`,
    `When done, call \`signal_outcome\` with one of: ${SIGNAL_OUTCOMES.join(', ')}.`,
    `If the task is complete and PR is open, call signal_outcome(outcome="success").`,
  ].filter(Boolean).join('\n\n');
}

// ─── User message (issue context) ───────────────────────────────────────────
async function buildUserMessage() {
  const { data: issue } = await ghApi(`/repos/${OWNER}/${REPO}/issues/${ISSUE_NUMBER}`);
  return [
    `You are the Developer Agent. Resolve issue #${ISSUE_NUMBER}.`,
    ``,
    `**Title:** ${issue.title || ''}`,
    ``,
    `**Body:**`,
    issue.body || '(no body)',
    ``,
    `First confirm the spec exists at specs/${String(ISSUE_NUMBER).padStart(3, '0')}-*/spec.md; if it does not,`,
    `call signal_outcome with outcome "spec_gap" and stop (do not write the spec yourself).`,
    `Otherwise start by reading the relevant files referenced in the issue, write a failing test,`,
    `implement the fix, verify tests pass, then open a PR. Finally call signal_outcome.`,
  ].join('\n');
}

// ─── Runtime adapters ───────────────────────────────────────────────────────
async function runCopilot({ system, user }) {
  // GitHub Models tool-calling format mirrors OpenAI's.
  const tools = toolDefs.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.schema },
  }));
  const messages = [
    { role: 'system', content: system },
    { role: 'user',   content: user },
  ];

  // ADR-332: route to the maintainer's own Azure OpenAI / Azure AI Foundry
  // deployment when RUNTIME_ENDPOINT is supplied; otherwise fall back to the
  // existing GitHub Models default (byte-for-byte unchanged).
  const runtimeEndpoint   = process.env.RUNTIME_ENDPOINT || '';
  const runtimeModel      = process.env.RUNTIME_MODEL || 'gpt-4o';
  const runtimeApiVersion = process.env.RUNTIME_API_VERSION || '';
  const runtimeCredential = process.env.RUNTIME_CREDENTIAL || process.env.GITHUB_TOKEN;
  if (!runtimeEndpoint) {
    // GitHub Models (models.inference.ai.azure.com) was retired on 2026-07-30: no hardcoded fallback host.
    throw new Error('No runtime endpoint: RUNTIME_ENDPOINT must be set to a runtime declared in src/runtimes.yml.');
  }
  if (!isAllowedRuntimeEndpoint(runtimeEndpoint)) {
    throw new Error(`RUNTIME_ENDPOINT host is not on the allowlist (must be an https URL ending in ${ALLOWED_RUNTIME_ENDPOINT_HOST_SUFFIXES.join(' or ')}): ${runtimeEndpoint}`);
  }
  if (runtimeEndpoint && !getDeclaredRuntimeEndpoints().has(runtimeEndpoint)) {
    throw new Error(`RUNTIME_ENDPOINT is not declared in src/runtimes.yml: ${runtimeEndpoint}`);
  }
  // Foundry v1 "Responses" endpoints (…/openai/v1/responses) use a different
  // request/response shape than chat/completions (flat tool defs, `input` items,
  // `function_call` / `function_call_output` items). Dispatch to a dedicated loop.
  if (runtimeEndpoint && /\/responses\/?$/.test(new URL(runtimeEndpoint).pathname)) {
    return runResponses({ system, user, runtimeEndpoint, runtimeModel, runtimeApiVersion, runtimeCredential });
  }
  const u            = new URL(runtimeEndpoint);
  const hostname     = u.hostname;
  const requestPath  = `${u.pathname.replace(/\/$/, '')}/chat/completions${runtimeApiVersion ? `?api-version=${runtimeApiVersion}` : ''}`;
  const requestHeaders = { 'api-key': runtimeCredential };

  for (let i = 0; i < MAX_ITERATIONS && finalOutcome === null; i++) {
    console.log(`[runner] iteration ${i + 1} (copilot)`);
    const body = JSON.stringify({
      model: runtimeModel,
      messages,
      tools,
      max_tokens: 4096,
    });
    const res = await httpsRequest({
      hostname,
      path: requestPath,
      method: 'POST',
      headers: {
        ...requestHeaders,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      body,
    });
    if (res.status !== 200) {
      console.error(`[runner] Models API ${res.status}: ${res.body.slice(0, 500)}`);
      return;
    }
    const data    = JSON.parse(res.body);
    recordUsage(runtimeModel, data);
    const message = data.choices?.[0]?.message;
    if (!message) { console.error('[runner] no message in response'); return; }

    messages.push(message);

    if (!message.tool_calls || message.tool_calls.length === 0) {
      console.log('[runner] no tool calls; finishing');
      return;
    }
    for (const call of message.tool_calls) {
      const args = (() => { try { return JSON.parse(call.function.arguments); } catch { return {}; } })();
      console.log(`[runner] tool ${call.function.name}: ${JSON.stringify(args).slice(0, 160)}`);
      const result = await executeTool(call.function.name, args);
      console.log(`[runner]   result: ${String(result).slice(0, 200)}`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: String(result).slice(0, 8000) });
    }
  }
}

// Azure AI Foundry / OpenAI "Responses" API loop (ADR-332).
async function runResponses({ system, user, runtimeEndpoint, runtimeModel, runtimeApiVersion, runtimeCredential }) {
  const tools = toolDefs.map(t => ({
    type: 'function', name: t.name, description: t.description, parameters: t.schema,
  }));
  const u = new URL(runtimeEndpoint);
  // The /openai/v1/ surface is versionless; do not send a dated api-version there.
  const sendApiVersion = runtimeApiVersion && !u.pathname.startsWith('/openai/v1/');
  const requestPath = `${u.pathname}${sendApiVersion ? `?api-version=${runtimeApiVersion}` : ''}`;
  let input = [{ role: 'user', content: user }];

  for (let i = 0; i < MAX_ITERATIONS && finalOutcome === null; i++) {
    console.log(`[runner] iteration ${i + 1} (copilot/responses)`);
    const body = JSON.stringify({
      model: runtimeModel,
      instructions: system,
      input,
      tools,
      // Reasoning models spend output budget on reasoning tokens; leave headroom.
      max_output_tokens: 16384,
      store: false,
    });
    const res = await httpsRequest({
      hostname: u.hostname,
      path: requestPath,
      method: 'POST',
      headers: {
        'api-key': runtimeCredential,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      body,
    });
    if (res.status !== 200) {
      console.error(`[runner] Responses API ${res.status}: ${res.body.slice(0, 500)}`);
      return;
    }
    const data   = JSON.parse(res.body);
    recordUsage(runtimeModel, data);
    const output = Array.isArray(data.output) ? data.output : [];
    if (output.length === 0) { console.error('[runner] no output in response'); return; }

    // Replay the full output (including reasoning items) so the model keeps its context.
    input = input.concat(output);

    const calls = output.filter(item => item.type === 'function_call');
    if (calls.length === 0) {
      console.log('[runner] no tool calls; finishing');
      return;
    }
    for (const call of calls) {
      const args = (() => { try { return JSON.parse(call.arguments); } catch { return {}; } })();
      console.log(`[runner] tool ${call.name}: ${JSON.stringify(args).slice(0, 160)}`);
      const result = await executeTool(call.name, args);
      console.log(`[runner]   result: ${String(result).slice(0, 200)}`);
      input.push({ type: 'function_call_output', call_id: call.call_id, output: String(result).slice(0, 8000) });
    }
  }
}

async function runClaude({ system, user }) {
  const tools = toolDefs.map(t => ({ name: t.name, description: t.description, input_schema: t.schema }));
  let messages = [{ role: 'user', content: user }];

  for (let i = 0; i < MAX_ITERATIONS && finalOutcome === null; i++) {
    console.log(`[runner] iteration ${i + 1} (claude)`);
    const body = JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 4096,
      system,
      tools,
      messages,
    });
    const res = await httpsRequest({
      hostname: 'api.anthropic.com',
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      body,
    });
    if (res.status !== 200) {
      console.error(`[runner] Anthropic API ${res.status}: ${res.body.slice(0, 500)}`);
      return;
    }
    const data = JSON.parse(res.body);
    // Cache reads/writes are billed prompt tokens too; count them so cost is not understated.
    recordUsage(CLAUDE_MODEL, data.usage && {
      usage: {
        input_tokens: (data.usage.input_tokens ?? 0) + (data.usage.cache_read_input_tokens ?? 0) + (data.usage.cache_creation_input_tokens ?? 0),
        output_tokens: data.usage.output_tokens,
      },
    });
    messages.push({ role: 'assistant', content: data.content });

    if (data.stop_reason === 'end_turn') { console.log('[runner] end_turn'); return; }
    if (data.stop_reason !== 'tool_use')  return;

    const toolResults = [];
    for (const block of data.content) {
      if (block.type !== 'tool_use') continue;
      console.log(`[runner] tool ${block.name}: ${JSON.stringify(block.input).slice(0, 160)}`);
      const result = await executeTool(block.name, block.input);
      console.log(`[runner]   result: ${String(result).slice(0, 200)}`);
      toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: String(result).slice(0, 8000) });
    }
    messages.push({ role: 'user', content: toolResults });
  }
}

// ─── Entry point ────────────────────────────────────────────────────────────
if (require.main === module) {
  (async () => {
    if (DEV_SMOKE_TEST) {
      const readResult = await executeTool('read_file', { path: '.quorumkit-dev-smoke.txt' });
      const commandResult = await executeTool('run_command', { command: 'printf smoke-tool-ok' });
      const outcomeResult = await executeTool('signal_outcome', {
        outcome: 'success',
        summary: 'Credential-free Developer runner smoke completed.',
      });
      console.log(`SMOKE_RESULT=${JSON.stringify({
        task: 'credential-free parity',
        tools: ['read_file', 'run_command', 'signal_outcome'],
        read: readResult.trim(),
        command: commandResult.trim(),
        outcome: finalOutcome,
        reporting: outcomeResult.trim(),
      })}`);
      process.exitCode = finalOutcome === 'success' ? 0 : 1;
      return;
    }

    // Configure git identity for any commits the runner makes.
    exec('git config user.name  "github-actions[bot]"');
    exec('git config user.email "github-actions[bot]@users.noreply.github.com"');

    await postFootprint('start');

    const system = buildSystemPrompt();
    const user   = await buildUserMessage();

    console.log(`[runner] runtime=${RUNTIME_KIND} runtime_name=${RUNTIME_NAME} issue=#${ISSUE_NUMBER} step=${STEP}`);

    if (RUNTIME_KIND === 'copilot') await runCopilot({ system, user });
    else                            await runClaude({  system, user });

    // If the agent never signalled an outcome, post a fail-safe one so the
    // orchestrator doesn't hang.
    if (finalOutcome === null) {
      console.warn('[runner] agent did not signal an outcome; defaulting to needs-human');
      await executeTool('signal_outcome', {
        outcome: 'needs-human',
        summary: 'Agent finished without signalling an outcome (max iterations reached or LLM ended turn early).',
      });
    }

    console.log(`[runner] final outcome: ${finalOutcome}`);
    process.exitCode = finalOutcome === 'success' ? 0 : 1;
  })().catch(async err => {
    console.error('[runner] FATAL:', err && err.stack || err);
    // Crashed before signalling: leave a visible stamp (no result marker, so the orchestrator
    // treats the finished run as a crash and ends it with runtime-error).
    if (finalOutcome === null) {
      await postFootprint('fail', { outcome: 'fail', marker: false, summary: `Runner crashed: ${(err && err.message) || err}` });
    }
    process.exit(1);
  });
} else {
  // Exported for unit testing
  module.exports = { executeTool, toolDefs, SIGNAL_OUTCOMES, recordUsage, currentUsage, buildFootprint, stripFootprintInstructions, buildSystemPrompt, buildUserMessage, isAllowedRuntimeEndpoint, getDeclaredRuntimeEndpoints };
}
