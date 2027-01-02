import { describe, it, expect } from 'vitest';
import {
  DEFAULT_TRUSTED_LOGINS, buildTrustedSet, isTrustedAuthor, trustedComments,
} from '../orchestrator/trusted-authors.js';

const by = login => ({ body: 'x', created_at: '2026-05-08T10:00:00Z', user: login ? { login } : undefined });

describe('trusted-authors.buildTrustedSet (FR-483-032)', () => {
  it('defaults to github-actions[bot]', () => {
    expect(DEFAULT_TRUSTED_LOGINS).toEqual(['github-actions[bot]']);
    expect([...buildTrustedSet()]).toEqual(['github-actions[bot]']);
  });

  it('an empty or absent list leaves the default unchanged', () => {
    expect([...buildTrustedSet([])]).toEqual(['github-actions[bot]']);
    expect([...buildTrustedSet(null)]).toEqual(['github-actions[bot]']);
    expect([...buildTrustedSet(undefined)]).toEqual(['github-actions[bot]']);
  });

  it('extends the default with listed logins, lower-cased', () => {
    const set = buildTrustedSet(['Operator-One', 'apm-orchestrator-bot']);
    expect(set.has('github-actions[bot]')).toBe(true);
    expect(set.has('operator-one')).toBe(true);
    expect(set.has('apm-orchestrator-bot')).toBe(true);
  });

  it('never trusts a human login implicitly', () => {
    expect(buildTrustedSet().has('dmitry-nalivaika')).toBe(false);
  });
});

describe('trusted-authors.isTrustedAuthor', () => {
  it('accepts the default bot, case-insensitively', () => {
    expect(isTrustedAuthor(by('github-actions[bot]'))).toBe(true);
    expect(isTrustedAuthor(by('GitHub-Actions[bot]'))).toBe(true);
  });

  it('rejects other users, missing authors and missing comments', () => {
    expect(isTrustedAuthor(by('mallory'))).toBe(false);
    expect(isTrustedAuthor(by(null))).toBe(false);
    expect(isTrustedAuthor(null)).toBe(false);
    expect(isTrustedAuthor(undefined)).toBe(false);
  });

  it('honours an extended set', () => {
    const set = buildTrustedSet(['operator']);
    expect(isTrustedAuthor(by('operator'), set)).toBe(true);
    expect(isTrustedAuthor(by('mallory'), set)).toBe(false);
  });
});

describe('trusted-authors.trustedComments', () => {
  it('keeps only trusted comments and tolerates a missing list', () => {
    const list = [by('github-actions[bot]'), by('mallory'), by(null)];
    expect(trustedComments(list)).toEqual([list[0]]);
    expect(trustedComments(undefined)).toEqual([]);
  });
});
