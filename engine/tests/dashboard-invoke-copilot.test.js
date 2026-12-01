import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER_FILE = join(REPO_ROOT, 'engine', 'dashboard', 'server.js');
const BRIDGE_DIR = join(REPO_ROOT, 'engine', 'dashboard', 'extensions', 'quorumkit-copilot-bridge');
const SERVER_SOURCE = readFileSync(SERVER_FILE, 'utf8');
const FRONTEND_SOURCE = readFileSync(join(REPO_ROOT, 'engine', 'dashboard', 'index.html'), 'utf8');

describe('dashboard Copilot bridge installation wiring', () => {
  it('resolves the packaged extension directory used by the dashboard', () => {
    const packageJson = JSON.parse(readFileSync(join(BRIDGE_DIR, 'package.json'), 'utf8'));

    expect(existsSync(BRIDGE_DIR)).toBe(true);
    expect(packageJson.name).toBe('quorumkit-copilot-bridge');
    expect(SERVER_SOURCE).toMatch(
      /path\.join\(DASHBOARD_DIR,\s*'extensions',\s*'quorumkit-copilot-bridge'\)/
    );
  });

  it('stores the generated context alongside its invocation-specific workspace', () => {
    expect(SERVER_SOURCE).toContain('`${invocationId}.copilot-agent-context.md`');
    expect(SERVER_SOURCE).toContain('`${invocationId}.code-workspace`');
  });

  it('surfaces bridge installation failures without claiming prompt delivery', () => {
    expect(SERVER_SOURCE).toContain('Copilot bridge installation failed');
    expect(SERVER_SOURCE).toContain("Ensure VS Code's");
    expect(SERVER_SOURCE).toContain('command is available, then invoke the agent again');
    expect(SERVER_SOURCE).toContain('if (copilotSucceeded)');
  });

  it('uses the allowlisted agent identity instead of the caller-supplied name in prompts', () => {
    expect(SERVER_SOURCE).toContain('const trustedAgentName = getCanonicalAgentName(agentId);');
    expect(SERVER_SOURCE).toContain('**${trustedAgentName}**');
    expect(SERVER_SOURCE).not.toContain('**${agentName}**');
  });

  it('sends the server-issued capability with dashboard agent actions', () => {
    expect(FRONTEND_SOURCE).toContain('wsCapability = typeof msg.capability');
    expect(FRONTEND_SOURCE).toContain("'X-QuorumKit-Invocation-Capability': wsCapability");
  });

  it('reports VS Code launch failures and only claims success after a launcher starts', () => {
    expect(SERVER_SOURCE).toContain("child.once('spawn'");
    expect(SERVER_SOURCE).toContain("child.once('error'");
    expect(SERVER_SOURCE).toContain("child.once('exit'");
    expect(SERVER_SOURCE).toContain('const launch = await launchDetached');
    expect(SERVER_SOURCE).toContain('if (launch.ok)');
  });

  it('propagates Copilot setup failures through both invocation endpoints', () => {
    expect(SERVER_SOURCE).toContain('const copilotResult = await handleCopilotInvoke');
    expect(SERVER_SOURCE).toContain('return { ...copilotResult, agentId, mode: \'copilot\' };');
    expect(SERVER_SOURCE).toContain('json(res, 200, { ...copilotResult, mode: \'copilot\' });');
    expect(SERVER_SOURCE).toContain('return { ok: false, error:');
  });

  it('does not mark an unsuccessful Copilot handoff as successful in the dashboard', () => {
    expect(SERVER_SOURCE).toContain('const copilotSucceeded = launched && bridgeInstalled;');
    expect(SERVER_SOURCE).toContain("level: copilotSucceeded ? 'success' : 'error'");
    expect(FRONTEND_SOURCE).toContain('if (!res.ok || data.ok !== true)');
    expect(FRONTEND_SOURCE).toContain("clog('error', data.error || 'Invoke failed')");
  });
});
