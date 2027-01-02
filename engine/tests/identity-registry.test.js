import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { buildLookup, resolveLogin, loadIdentities } from '../orchestrator/identity-registry.js';

const sample = {
  identities: [
    { agent: 'qa-agent', logins: ['github-actions[bot]', 'apm-qa-bot'] },
    { agent: 'dev-agent', logins: ['apm-dev-bot'] },
  ],
};

describe('identity-registry.buildLookup', () => {
  it('builds a case-insensitive login map', () => {
    const r = buildLookup(sample);
    expect(r.ok).toBe(true);
    expect(resolveLogin(r.byLogin, 'apm-dev-bot')).toBe('dev-agent');
    expect(resolveLogin(r.byLogin, 'APM-Dev-Bot')).toBe('dev-agent');
    expect(resolveLogin(r.byLogin, 'github-actions[bot]')).toBe('qa-agent');
  });

  it('returns null for unknown logins', () => {
    const r = buildLookup(sample);
    expect(resolveLogin(r.byLogin, 'random-user')).toBeNull();
  });

  it('rejects schema-invalid input', () => {
    const r = buildLookup({});
    expect(r.ok).toBe(false);
    expect(r.errors[0].code).toBe('SCHEMA_INVALID');
  });

  it('supports many-to-one mapping', () => {
    const many = {
      identities: [
        { agent: 'qa-agent', logins: ['a', 'b', 'c'] },
      ],
    };
    const r = buildLookup(many);
    expect(resolveLogin(r.byLogin, 'a')).toBe('qa-agent');
    expect(resolveLogin(r.byLogin, 'b')).toBe('qa-agent');
    expect(resolveLogin(r.byLogin, 'c')).toBe('qa-agent');
  });
});

describe('identity-registry orchestrator_logins (FR-483-032)', () => {
  it('returns an empty list when orchestrator_logins is absent', () => {
    const r = buildLookup(sample);
    expect(r.ok).toBe(true);
    expect(r.orchestratorLogins).toEqual([]);
  });

  it('returns the listed logins, lower-cased', () => {
    const r = buildLookup({ ...sample, orchestrator_logins: ['Operator-One', 'apm-bot'] });
    expect(r.ok).toBe(true);
    expect(r.orchestratorLogins).toEqual(['operator-one', 'apm-bot']);
  });

  it.each([
    ['a string', 'operator'],
    ['an empty string entry', ['']],
    ['a non-string entry', [42]],
    ['duplicate entries', ['a', 'a']],
  ])('rejects %s', (_label, value) => {
    const r = buildLookup({ ...sample, orchestrator_logins: value });
    expect(r.ok).toBe(false);
    expect(r.errors[0].code).toBe('SCHEMA_INVALID');
  });

  it('still rejects unknown top-level keys', () => {
    expect(buildLookup({ ...sample, something_else: [] }).ok).toBe(false);
  });
});

describe('identity-registry.loadIdentities orchestratorLogins', () => {
  async function load(yamlText) {
    const dir = await mkdtemp(path.join(tmpdir(), 'ids-'));
    try {
      if (yamlText != null) {
        await mkdir(path.join(dir, 'src'), { recursive: true });
        await writeFile(path.join(dir, 'src', 'agent-identities.yml'), yamlText);
      }
      return await loadIdentities(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('returns an empty list when the file is missing', async () => {
    const r = await load(null);
    expect(r.found).toBe(false);
    expect(r.orchestratorLogins).toEqual([]);
  });

  it('returns the configured logins', async () => {
    const r = await load('identities:\n  - agent: qa-agent\n    logins: [a]\norchestrator_logins:\n  - Operator\n');
    expect(r.errors).toEqual([]);
    expect(r.orchestratorLogins).toEqual(['operator']);
  });

  it('returns an empty list when the file is invalid', async () => {
    const r = await load('identities: []\n');
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.orchestratorLogins).toEqual([]);
  });
});
