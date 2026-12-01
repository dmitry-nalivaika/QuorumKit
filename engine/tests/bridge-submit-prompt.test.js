/**
 * Unit tests for bridge extension submitPrompt logic.
 *
 * FR-006: submitPrompt MUST NOT call workbench.action.chat.open when no
 *         agent-mode command succeeds — it must use clipboard + notification.
 * FR-007: submitPrompt MUST poll for Agent mode readiness instead of using
 *         a fixed 1200 ms delay.
 *
 * Strategy: the extension exports `_submitPromptCore(prompt, api)` which
 * accepts a mock vscode-like API object, enabling pure unit testing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';

const REPO_ROOT    = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BRIDGE_FILE  = resolve(REPO_ROOT, 'engine', 'dashboard', 'extensions',
                             'quorumkit-copilot-bridge', 'extension.js');

// Dynamically require the extension (it's CommonJS, not ESM)
const require_ = createRequire(import.meta.url);

// ─── Minimal vscode mock factory ─────────────────────────────────────────────
function makeMockVscode(availableCommands = [], cmdBehavior = {}, workspace = {}) {
  const calledWith = [];

  return {
    calledWith,
    commands: {
      getCommands: vi.fn(async () => availableCommands),
      executeCommand: vi.fn(async (id, ...args) => {
        calledWith.push({ id, args });
        if (cmdBehavior[id]) {
          return cmdBehavior[id]({ id, args });
        }
        // Default: throw (command not available / fails)
        throw new Error(`command not available: ${id}`);
      }),
    },
    env: {
      clipboard: {
        readText: vi.fn(async () => ''),
        writeText: vi.fn(async () => {}),
      },
    },
    window: {
      showInformationMessage: vi.fn(),
      showErrorMessage: vi.fn(),
    },
    workspace: { workspaceFolders: [], ...workspace },
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function wasCommandCalled(mock, commandId) {
  return mock.calledWith.some(c => c.id === commandId);
}

// ─── Load extension ───────────────────────────────────────────────────────────
let _submitPromptCore;
let _tryInjectOnce;

try {
  // The extension exports its prompt submission and injection seams for tests.
  const ext = require_(BRIDGE_FILE);
  _submitPromptCore = ext._submitPromptCore;
  _tryInjectOnce = ext._tryInjectOnce;
} catch (e) {
  _submitPromptCore = null;
  _tryInjectOnce = null;
}

// ─── Test options: skip production warm-up delays ────────────────────────────
// chatReadyDelay: 0 — skip the 2 s Copilot LM warm-up delay
// agentModeMaxMs: 500 — short polling window is sufficient in unit tests
const TEST_OPTS = { chatReadyDelay: 0, agentModeMaxMs: 500, retryDelay: 0 };

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('FR-006: no workbench.action.chat.open fallback when no agent-mode command succeeds', () => {
  it('exports _submitPromptCore for unit testing', () => {
    // This test fails before implementation when the export does not exist.
    expect(typeof _submitPromptCore).toBe('function');
  });

  it('does NOT call workbench.action.chat.open when no agent-mode commands succeed', async () => {
    if (!_submitPromptCore) return; // skip if export missing

    // Available commands: chat.open (must NOT be used as fallback), focusInput,
    // and a copilot command to satisfy waitForChatReady quickly.
    const mock = makeMockVscode(
      [
        'workbench.action.chat.open',       // present but MUST NOT be called as fallback
        'workbench.action.chat.focusInput',
        'workbench.action.chat.submit',
        'github.copilot.someOtherCmd',
      ],
      {
        'workbench.action.chat.focusInput': () => undefined,
        'workbench.action.chat.submit':     () => undefined,
      }
    );

    await _submitPromptCore('hello world', mock, TEST_OPTS);

    expect(wasCommandCalled(mock, 'workbench.action.chat.open')).toBe(false);
  });

  it('reports failed delivery when no Agent-mode command succeeds', async () => {
    if (!_submitPromptCore) return;

    // No openAgent/setMode commands available — only chat.open (must be ignored)
    const mock = makeMockVscode(
      [
        'workbench.action.chat.open',
        'workbench.action.chat.focusInput',
        'github.copilot.someOtherCmd',
      ],
      {
        'workbench.action.chat.focusInput': () => undefined,
      }
    );

    const result = await _submitPromptCore('test prompt', mock, TEST_OPTS);

    expect(mock.env.clipboard.writeText).toHaveBeenCalled();
    const writes = mock.env.clipboard.writeText.mock.calls.map(c => c[0]);
    expect(writes.some(w => w === 'test prompt')).toBe(true);
    expect(result).toBe(false);
    expect(mock.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringMatching(/Agent mode|Copilot Chat/i)
    );
  });

  it('reports failed delivery when Agent mode opens but prompt submission fails', async () => {
    if (!_submitPromptCore) return;

    const mock = makeMockVscode([
      'workbench.action.chat.open',
      'workbench.action.chat.openAgent',
      'workbench.action.chat.focusInput',
      'workbench.action.chat.submit',
      'workbench.action.chat.acceptInput',
      'github.copilot.someOtherCmd',
    ], {
      'workbench.action.chat.openAgent': () => undefined,
      'workbench.action.chat.focusInput': () => undefined,
    });

    const result = await _submitPromptCore('fallback prompt', mock, TEST_OPTS);

    expect(result).toBe(false);
    expect(mock.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringMatching(/paste|retry|Copilot Chat/i)
    );
    expect(mock.window.showInformationMessage).not.toHaveBeenCalled();
  });
});

describe('FR-007: polling replaces fixed 1200 ms delay', () => {
  it('calls workbench.action.chat.focusInput to poll for Agent mode readiness', async () => {
    if (!_submitPromptCore) return;

    const mock = makeMockVscode(
      [
        'workbench.action.chat.open',        // needed for waitForChatReady
        'workbench.action.chat.openAgent',
        'workbench.action.chat.focusInput',
        'workbench.action.chat.submit',
        'github.copilot.someOtherCmd',
      ],
      {
        'workbench.action.chat.openAgent':  () => undefined,
        'workbench.action.chat.focusInput': () => undefined,
        'workbench.action.chat.submit':     () => undefined,
      }
    );

    await _submitPromptCore('polling test', mock, TEST_OPTS);

    expect(wasCommandCalled(mock, 'workbench.action.chat.focusInput')).toBe(true);
  });

  it('proceeds to submit after polling resolves even if focusInput takes multiple attempts', async () => {
    if (!_submitPromptCore) return;

    let focusCallCount = 0;
    const mock = makeMockVscode(
      [
        'workbench.action.chat.open',        // needed for waitForChatReady
        'workbench.action.chat.openAgent',
        'workbench.action.chat.focusInput',
        'editor.action.clipboardPasteAction',
        'workbench.action.chat.submit',
        'github.copilot.someOtherCmd',
      ],
      {
        'workbench.action.chat.openAgent': () => undefined,
        'workbench.action.chat.focusInput': () => {
          focusCallCount++;
          if (focusCallCount < 3) throw new Error('not ready yet');
          return undefined; // ready on 3rd attempt
        },
        'editor.action.clipboardPasteAction': () => undefined,
        'workbench.action.chat.submit': () => undefined,
      }
    );

    const result = await _submitPromptCore('retry test', mock, TEST_OPTS);

    expect(focusCallCount).toBeGreaterThanOrEqual(3);
    expect(result).toBe(true);
  }, 10_000);
});

describe('Copilot prompt delivery is scoped to the invocation workspace', () => {
  const readyCommands = [
    'workbench.action.chat.open',
    'workbench.action.chat.openAgent',
    'workbench.action.chat.focusInput',
    'editor.action.clipboardPasteAction',
    'workbench.action.chat.submit',
    'github.copilot.someOtherCmd',
  ];
  const successfulCommands = {
    'workbench.action.chat.openAgent': () => undefined,
    'workbench.action.chat.focusInput': () => undefined,
    'editor.action.clipboardPasteAction': () => undefined,
    'workbench.action.chat.submit': () => undefined,
  };

  it('submits one invocation once and submits a different invocation independently', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qk-copilot-injection-'));
    const workspacesDir = join(root, '.apm-workspaces');
    mkdirSync(workspacesDir, { recursive: true });

    try {
      const workspaceA = join(workspacesDir, 'developer-1.code-workspace');
      const workspaceB = join(workspacesDir, 'qa-2.code-workspace');
      writeFileSync(workspaceA, '{}', 'utf8');
      writeFileSync(workspaceB, '{}', 'utf8');
      writeFileSync(
        join(workspacesDir, 'developer-1.copilot-agent-context.md'),
        '## Copilot Chat prompt\n```\nPrompt for developer invocation\n```',
        'utf8',
      );
      writeFileSync(
        join(workspacesDir, 'qa-2.copilot-agent-context.md'),
        '## Copilot Chat prompt\n```\nPrompt for QA invocation\n```',
        'utf8',
      );

      const workspaceApi = workspaceFile => ({
        workspaceFolders: [{ uri: { fsPath: root } }],
        workspaceFile: { fsPath: workspaceFile },
      });
      const mockA = makeMockVscode(readyCommands, successfulCommands, workspaceApi(workspaceA));
      const mockB = makeMockVscode(readyCommands, successfulCommands, workspaceApi(workspaceB));

      expect(typeof _tryInjectOnce).toBe('function');
      await _tryInjectOnce(mockA);
      await _tryInjectOnce(mockA);
      await _tryInjectOnce(mockB);

      const submittedA = mockA.calledWith.filter(c => c.id === 'workbench.action.chat.submit');
      const submittedB = mockB.calledWith.filter(c => c.id === 'workbench.action.chat.submit');
      expect(submittedA).toHaveLength(1);
      expect(submittedB).toHaveLength(1);
      expect(mockA.env.clipboard.writeText).toHaveBeenCalledWith('Prompt for developer invocation');
      expect(mockB.env.clipboard.writeText).toHaveBeenCalledWith('Prompt for QA invocation');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not write a delivery marker when no prompt can be submitted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qk-copilot-failure-'));
    const workspacesDir = join(root, '.apm-workspaces');
    mkdirSync(workspacesDir, { recursive: true });
    const workspaceFile = join(workspacesDir, 'developer-3.code-workspace');
    writeFileSync(workspaceFile, '{}', 'utf8');
    writeFileSync(
      join(workspacesDir, 'developer-3.copilot-agent-context.md'),
      '## Copilot Chat prompt\n```\nPrompt that cannot be submitted\n```',
      'utf8',
    );

    try {
      const mock = makeMockVscode(
        ['workbench.action.chat.open', 'github.copilot.someOtherCmd'],
        {},
        {
          workspaceFolders: [{ uri: { fsPath: root } }],
          workspaceFile: { fsPath: workspaceFile },
        },
      );

      const result = await _tryInjectOnce(mock);

      expect(result).toBe(false);
      expect(existsSync(join(workspacesDir, '.injected', 'developer-3'))).toBe(false);
      expect(mock.window.showErrorMessage).toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
