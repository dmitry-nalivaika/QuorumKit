import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);
const { ensureBridgeExtensionInstalled } = require('../dashboard/bridge-install.js');

const VERSION = '1.2.3';
const PACKAGE = {
  name: 'quorumkit-copilot-bridge',
  publisher: 'quorumkit',
  version: VERSION,
};

const tempDirs = [];

function makeFixture({ installSucceeds = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'qk-bridge-install-test-'));
  tempDirs.push(root);
  const extensionDir = join(root, 'extension');
  mkdirSync(extensionDir);
  writeFileSync(join(extensionDir, 'package.json'), JSON.stringify(PACKAGE));
  writeFileSync(join(extensionDir, 'extension.js'), '');
  writeFileSync(join(extensionDir, '.installed-version'), VERSION);

  const codeBin = join(root, 'code');
  const stateFile = join(root, 'installed');
  const callsFile = join(root, 'calls.jsonl');
  writeFileSync(codeBin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.QK_BRIDGE_CALLS, JSON.stringify(args) + '\\n');
if (args[0] === '--list-extensions') {
  if (fs.existsSync(process.env.QK_BRIDGE_STATE)) {
    console.log('${PACKAGE.publisher}.${PACKAGE.name}@${VERSION}');
  }
  process.exit(0);
}
if (args[0] === '--install-extension') {
  if (process.env.QK_BRIDGE_INSTALL_SUCCEEDS === 'true') {
    fs.writeFileSync(process.env.QK_BRIDGE_STATE, 'installed');
  }
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(codeBin, 0o755);

  return {
    codeBin,
    extensionDir,
    stateFile,
    callsFile,
    spawnEnv: () => ({
      ...process.env,
      QK_BRIDGE_CALLS: callsFile,
      QK_BRIDGE_STATE: stateFile,
      QK_BRIDGE_INSTALL_SUCCEEDS: String(installSucceeds),
    }),
  };
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('dashboard bridge installation', () => {
  it('repairs an absent bridge even when the marker claims the current version', () => {
    const fixture = makeFixture();
    const logs = [];

    expect(ensureBridgeExtensionInstalled(fixture.codeBin, 'developer', {
      extensionDir: fixture.extensionDir,
      spawnEnv: fixture.spawnEnv,
      broadcast: (...args) => logs.push(args),
    })).toBe(true);
    expect(ensureBridgeExtensionInstalled(fixture.codeBin, 'developer', {
      extensionDir: fixture.extensionDir,
      spawnEnv: fixture.spawnEnv,
      broadcast: (...args) => logs.push(args),
    })).toBe(true);

    const calls = readFileSync(fixture.callsFile, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(calls.map(args => args[0])).toEqual([
      '--list-extensions',
      '--install-extension',
      '--list-extensions',
      '--list-extensions',
    ]);
    expect(existsSync(fixture.stateFile)).toBe(true);
    expect(logs.some(([, entry]) => entry.level === 'success')).toBe(true);
  });

  it('does not report success when the install command leaves the bridge absent', () => {
    const fixture = makeFixture({ installSucceeds: false });

    expect(() => ensureBridgeExtensionInstalled(fixture.codeBin, 'developer', {
      extensionDir: fixture.extensionDir,
      spawnEnv: fixture.spawnEnv,
      broadcast: () => {},
    })).toThrow(/not present after installation/);
  });
});
