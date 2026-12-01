// vscode is available when running inside the VS Code extension host.
// Graceful fallback lets the module load in unit tests without crashing.
let vscode;
try { vscode = require('vscode'); } catch { /* running outside VS Code host — tests inject API */ }
const fs = require('fs');
const path = require('path');

const CONTEXT_FILE = '.copilot-agent-context.md';
const MARKER_DIR   = '.apm-workspaces';
const inFlight     = new Set();

/**
 * Extract the prompt block from .copilot-agent-context.md.
 * The orchestrator wraps the prompt in the first triple-backtick fence
 * under the "## Copilot Chat prompt" heading.
 */
function extractPrompt(md) {
  const headerIdx = md.indexOf('## Copilot Chat prompt');
  if (headerIdx === -1) return null;
  const after = md.slice(headerIdx);
  const m = after.match(/```[^\n]*\n([\s\S]*?)\n```/);
  return m ? m[1].trim() : null;
}

/** Find the most-recent agent-id marker the orchestrator wrote. */
function readAgentMarker(rootPath) {
  try {
    const dir = path.join(rootPath, MARKER_DIR);
    if (!fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.code-workspace'));
    if (!files.length) return null;
    files.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs -
                         fs.statSync(path.join(dir, a)).mtimeMs);
    return path.basename(files[0], '.code-workspace');
  } catch { return null; }
}

/**
 * Core submit logic — accepts a `api` object that mirrors the vscode API.
 * Pass `null` (or omit) to use the real VS Code extension host globals.
 * Accepting an injected API makes the function unit-testable without the
 * VS Code runtime.
 *
 * `opts.chatReadyDelay` — ms to wait after Copilot Chat is detected ready
 *   (default 2000; set to 0 in tests to skip the production warm-up delay).
 * `opts.agentModeMaxMs` — max ms to poll for Agent mode readiness (default 5000).
 *
 * FR-006: MUST NOT call workbench.action.chat.open as a fallback when no
 *         agent-mode command succeeds — that resets the session to Ask mode.
 * FR-007: MUST poll for Agent mode readiness instead of using a fixed delay.
 */
async function _submitPromptCore(prompt, api, {
  chatReadyDelay = 2000,
  agentModeMaxMs = 5000,
  retryDelay = 3000,
} = {}) {
  // Strategy:
  //   1. Wait for Copilot Chat to register its commands AND the LM to wake up.
  //   2. Log every chat-related command available (helps diagnose mode IDs).
  //   3. Open the chat in Agent mode WITHOUT a query.
  //   4. Try every known "switch to agent mode" command — first that wins, wins.
  //   5. FR-007: Poll for Agent mode readiness — do NOT use a fixed delay.
  //   6. Submit the query via a SEPARATE call (not bundled with chat.open),
  //      which avoids the race where the prompt is sent before the mode
  //      switch lands.

  const vsc = api || vscode;

  async function tryCmd(id, ...args) {
    try {
      await vsc.commands.executeCommand(id, ...args);
      console.log(`[QuorumKit] cmd ok: ${id}`);
      return true;
    } catch (e) {
      console.log(`[QuorumKit] cmd fail: ${id} → ${e && e.message}`);
      return false;
    }
  }

  // Wait until Copilot Chat has registered its commands (max 8s), then a bit
  // more for the language model to come online.
  async function waitForChatReady() {
    for (let i = 0; i < 40; i++) {
      const all = await vsc.commands.getCommands(true);
      if (all.includes('workbench.action.chat.open')) {
        // Also wait for any github.copilot.* command (means Copilot Chat ext
        // has finished activating, not just the built-in chat shell).
        if (all.some(c => c.startsWith('github.copilot.'))) {
          await new Promise(r => setTimeout(r, chatReadyDelay));
          return true;
        }
      }
      await new Promise(r => setTimeout(r, 200));
    }
    return false;
  }

  // FR-007: Poll until the Agent-mode chat input is focusable — up to maxMs.
  // Using a command-availability signal is more reliable than a fixed delay.
  async function waitForAgentModeReady(maxMs) {
    const start = Date.now();
    while (Date.now() - start < maxMs) {
      try {
        await vsc.commands.executeCommand('workbench.action.chat.focusInput');
        console.log('[QuorumKit] agent mode ready (focusInput succeeded)');
        return true;
      } catch {
        await new Promise(r => setTimeout(r, 150));
      }
    }
    console.log('[QuorumKit] agent mode ready: timed out — proceeding anyway');
    return false;
  }

  const ready = await waitForChatReady();
  console.log(`[QuorumKit] chat ready: ${ready}`);
  if (!ready) {
    reportDeliveryError(
      vsc,
      'Copilot Chat did not become ready. Confirm the GitHub Copilot Chat extension is installed and enabled, then run "QuorumKit: Submit Current Agent Prompt to Copilot Chat" again.'
    );
    return false;
  }

  // Diagnostic: dump all chat / copilot commands so we can see what's there.
  const all = await vsc.commands.getCommands(true);
  const interesting = all.filter(c =>
    /chat|copilot|agent/i.test(c) && !c.startsWith('_')
  ).sort();
  console.log(`[QuorumKit] chat-related commands (${interesting.length}):`);
  for (const c of interesting) console.log(`  ${c}`);

  // Step 1 — Open the chat panel directly in Agent mode.
  // CRITICAL: do NOT call chat.open afterwards — it resets the mode to Ask
  // and submits the query there. Once openAgent succeeds, we keep that
  // chat session and submit into IT.
  let modeSwitched = false;
  const modeAttempts = [
    ['workbench.action.chat.openAgent'],
    ['github.copilot.chat.openAgent'],
    ['github.copilot.openAgent'],
    ['workbench.action.chat.setMode', 'agent'],
    ['github.copilot.chat.setMode', 'agent'],
    ['workbench.action.chat.toggleAgentMode'],
  ];
  for (const [id, ...args] of modeAttempts) {
    if (all.includes(id)) {
      modeSwitched = await tryCmd(id, ...args);
      if (modeSwitched) break;
    }
  }
  console.log(`[QuorumKit] agent mode switched: ${modeSwitched}`);

  // FR-006: If no Agent-mode command is available, fall back to clipboard +
  // notification ONLY. We MUST NOT call workbench.action.chat.open here —
  // that command resets the Copilot Chat session to Ask mode regardless of
  // any mode argument.
  if (!modeSwitched) {
    console.log('[QuorumKit] no agent-mode command available — automatic delivery failed');
    try {
      await vsc.env.clipboard.writeText(prompt);
    } catch (e) {
      console.error(`[QuorumKit] could not copy the prompt to the clipboard: ${e.message || e}`);
    }
    reportDeliveryError(
      vsc,
      'Could not open Copilot Chat in Agent mode. Enable GitHub Copilot Chat, switch to Agent mode, then run "QuorumKit: Submit Current Agent Prompt to Copilot Chat" again. The prompt was copied to the clipboard when available.'
    );
    return false;
  }

  // FR-007: Poll until the Agent-mode chat is ready (max 5 s).
  // A command-availability signal is used instead of a fixed delay.
  await waitForAgentModeReady(agentModeMaxMs);

  // Step 2 — Submit the prompt INTO the already-open Agent chat.
  // We deliberately avoid `workbench.action.chat.open` here — that command
  // creates/reopens a chat session and silently reverts the mode.
  async function submitOnce() {
    // A) Most reliable cross-version path: focus chat input → paste → submit.
    const savedClip = await vsc.env.clipboard.readText().catch(() => '');
    await vsc.env.clipboard.writeText(prompt);
    const focused =
      await tryCmd('workbench.action.chat.focusInput') ||
      await tryCmd('workbench.action.chatEditor.focusInput') ||
      await tryCmd('workbench.panel.chat.view.copilot.focus');
    if (focused) {
      await new Promise(r => setTimeout(r, 200));
      const pasted = await tryCmd('editor.action.clipboardPasteAction');
      if (pasted) {
        await new Promise(r => setTimeout(r, 150));
        // Restore the user's clipboard before submitting.
        try { await vsc.env.clipboard.writeText(savedClip); } catch { /* */ }
        // Submit only after the prompt was pasted into the focused chat input.
        const submitted =
          await tryCmd('workbench.action.chat.submit') ||
          await tryCmd('workbench.action.chat.acceptInput');
        if (submitted) return true;
      } else {
        try { await vsc.env.clipboard.writeText(savedClip); } catch { /* */ }
      }
    } else {
      // restore clipboard if we couldn't focus
      try { await vsc.env.clipboard.writeText(savedClip); } catch { /* */ }
    }

    // B) Fallback: pass the prompt as input value to acceptInput.
    if (await tryCmd('workbench.action.chat.acceptInput', prompt)) return true;
    if (await tryCmd('workbench.action.chat.acceptInput', { inputValue: prompt })) return true;

    return false;
  }

  let ok;
  try {
    ok = await submitOnce();
    if (!ok) {
      // Cold-start retry: LM might not be ready yet.
      await new Promise(r => setTimeout(r, retryDelay));
      ok = await submitOnce();
    }
  } catch (e) {
    reportDeliveryError(vsc, `Prompt submission failed: ${e.message || e}. Restart Copilot Chat and retry the command.`);
    return false;
  }

  if (ok) return true;

  // Keep the prompt available for recovery, but do not claim it was submitted.
  try {
    await vsc.env.clipboard.writeText(prompt);
  } catch (e) {
    console.error(`[QuorumKit] could not copy the prompt to the clipboard: ${e.message || e}`);
  }
  reportDeliveryError(
    vsc,
    'Copilot Chat did not accept the prompt. Confirm Agent mode is active, paste the copied prompt if available, and run "QuorumKit: Submit Current Agent Prompt to Copilot Chat" to retry.'
  );
  return false;
}

function reportDeliveryError(api, message) {
  const formatted = `QuorumKit Copilot Bridge: ${message}`;
  console.error(`[QuorumKit] ${message}`);
  api.window.showErrorMessage(formatted);
}

async function submitPrompt(prompt, api) {
  try {
    return await _submitPromptCore(prompt, api, {});
  } catch (e) {
    reportDeliveryError(api || vscode, `Prompt delivery failed: ${e.message || e}. Restart Copilot Chat and retry the command.`);
    return false;
  }
}

async function tryInjectOnce(api = vscode) {
  const folders = api.workspace.workspaceFolders;
  if (!folders || !folders.length) return;
  const root = folders[0].uri.fsPath;
  const workspaceFile = api.workspace.workspaceFile && api.workspace.workspaceFile.fsPath;

  let agentId;
  let ctxPath;
  const invocationDir = path.resolve(root, MARKER_DIR);
  if (
    workspaceFile &&
    path.dirname(path.resolve(workspaceFile)) === invocationDir &&
    workspaceFile.endsWith('.code-workspace')
  ) {
    agentId = path.basename(workspaceFile, '.code-workspace');
    ctxPath = path.join(invocationDir, `${agentId}.copilot-agent-context.md`);
  } else {
    ctxPath = path.join(root, CONTEXT_FILE);
    agentId = readAgentMarker(root) || 'default';
  }

  if (!fs.existsSync(ctxPath)) {
    if (path.dirname(ctxPath) === invocationDir) {
      reportDeliveryError(
        api,
        `No prompt context was found for workspace "${agentId}". Reinvoke the agent from the dashboard to regenerate it.`
      );
    }
    return false;
  }

  // Per-invocation deduplication: each unique workspace has its own marker.
  const flagDir = path.join(root, MARKER_DIR, '.injected');
  const flag    = path.join(flagDir, agentId);
  const key = `${path.resolve(root)}:${agentId}`;
  if (fs.existsSync(flag)) return true;
  if (inFlight.has(key)) return false;

  const md = fs.readFileSync(ctxPath, 'utf8');
  const prompt = extractPrompt(md);
  if (!prompt) {
    reportDeliveryError(api, `Prompt context for workspace "${agentId}" is empty. Reinvoke the agent from the dashboard.`);
    return false;
  }

  try {
    fs.mkdirSync(flagDir, { recursive: true });
  } catch (e) {
    reportDeliveryError(api, `Could not create the delivery marker for "${agentId}": ${e.message || e}. Check workspace permissions and retry.`);
    return false;
  }

  inFlight.add(key);
  try {
    const ok = await submitPrompt(prompt, api);
    if (!ok) return false;
    try {
      fs.writeFileSync(flag, new Date().toISOString(), { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') {
        reportDeliveryError(api, `Prompt was submitted, but its delivery marker could not be saved: ${e.message || e}. Avoid rerunning this invocation.`);
      }
    }
    return true;
  } finally {
    inFlight.delete(key);
  }
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('quorumkit.submitAgentPrompt', () => tryInjectOnce())
  );
  // Fire and forget on startup
  tryInjectOnce().catch(err => reportDeliveryError(vscode, `Prompt injection failed: ${err.message || err}`));
}

function deactivate() {}

module.exports = { activate, deactivate, _submitPromptCore, _tryInjectOnce: tryInjectOnce };
