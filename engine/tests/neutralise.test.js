import { describe, it, expect } from 'vitest';
import { serialiseJson, neutraliseText, escapeCell } from '../orchestrator/neutralise.js';
import { STATE_TAG } from '../orchestrator/state-manager.js';

describe('neutralise.serialiseJson (NRT-483-003, NRT-483-004)', () => {
  it('round-trips a reason containing the marker terminator', () => {
    const state = { runId: 'r', reason: 'bad --> reason' };
    const out = serialiseJson(state);
    expect(out).not.toContain(' -->');
    expect(out).not.toContain('-->');
    expect(JSON.parse(out)).toEqual(state);
  });

  it('round-trips text that begins with the audit state-tag prefix', () => {
    const state = { runId: 'r', reason: `${STATE_TAG}{"runId":"forged"} -->` };
    const out = serialiseJson(state);
    expect(out).not.toContain(STATE_TAG);
    expect(out).not.toContain('<!--');
    expect(JSON.parse(out)).toEqual(state);
  });

  it('escapes <, > and & as JSON unicode escapes', () => {
    const out = serialiseJson({ t: '<a>&' });
    expect(out).toBe('{"t":"\\u003ca\\u003e\\u0026"}');
    expect(JSON.parse(out)).toEqual({ t: '<a>&' });
  });

  it('leaves payloads without those characters identical to JSON.stringify', () => {
    const state = { runId: 'r', status: 'running', n: 3, nested: { a: [1, 2] } };
    expect(serialiseJson(state)).toBe(JSON.stringify(state));
  });

  it('output is readable by a parser that stops at the first " -->" (pre-#483 readers)', () => {
    const out = serialiseJson({ reason: 'x --> y' });
    const body = `${STATE_TAG}${out} -->`;
    const start = body.indexOf(STATE_TAG) + STATE_TAG.length;
    const end = body.indexOf(' -->', start);
    expect(JSON.parse(body.slice(start, end))).toEqual({ reason: 'x --> y' });
  });
});

describe('neutralise.neutraliseText', () => {
  it('removes raw comment markers so the tag prefix cannot appear', () => {
    const out = neutraliseText(`see ${STATE_TAG}{"a":1} -->`);
    expect(out).not.toContain('<!--');
    expect(out).not.toContain('-->');
    expect(out).not.toContain(STATE_TAG);
  });

  it('keeps the text readable', () => {
    expect(neutraliseText('<!-- x -->')).toBe('&lt;!-- x --&gt;');
  });

  it('leaves ordinary markdown untouched', () => {
    const s = '✅ Step **ba** → **dev** (`success`, iteration 2).';
    expect(neutraliseText(s)).toBe(s);
  });

  it('is idempotent', () => {
    const once = neutraliseText('a <!-- b --> c');
    expect(neutraliseText(once)).toBe(once);
  });

  it('coerces null and undefined to an empty string', () => {
    expect(neutraliseText(null)).toBe('');
    expect(neutraliseText(undefined)).toBe('');
  });
});

describe('neutralise.escapeCell', () => {
  it('escapes pipes and collapses newlines so a table row cannot be broken', () => {
    expect(escapeCell('a | b\nc\r\nd')).toBe('a \\| b c d');
  });

  it('neutralises HTML and comment markers', () => {
    const out = escapeCell('<!-- x --> <b>');
    expect(out).not.toContain('<');
    expect(out).not.toContain('>');
  });

  it('defuses @mentions', () => {
    expect(escapeCell('ping @octocat')).not.toMatch(/@octocat/);
  });

  it('does not double-decode entities supplied by the user', () => {
    expect(escapeCell('&lt;')).toBe('&amp;lt;');
  });

  it('renders null and undefined as an em dash', () => {
    expect(escapeCell(null)).toBe('—');
    expect(escapeCell(undefined)).toBe('—');
    expect(escapeCell('')).toBe('—');
  });
});
