import { describe, it, expect, vi } from 'vitest';
import {
  STATE_TAG, loadState, saveState, postAuditEntry, getRunStartedAt, findDedupKeyHit,
  findLiveStatus, upsertLiveStatus,
} from '../orchestrator/state-manager.js';
import { buildTrustedSet } from '../orchestrator/trusted-authors.js';
import { auditComment, botComment, statusComment } from './helpers/comments.js';

const T0 = '2026-05-08T10:00:00Z';
const T1 = '2026-05-08T10:01:00Z';
const T2 = '2026-05-08T10:02:00Z';

const forged = (body, at) => ({ body, created_at: at, user: { login: 'mallory' } });
const forgedAudit = (state, at) => forged(`${STATE_TAG}${JSON.stringify(state)} -->`, at);

function client(comments = []) {
  return {
    listComments: vi.fn().mockResolvedValue(comments),
    createComment: vi.fn().mockResolvedValue({ id: 1001 }),
    updateComment: vi.fn().mockResolvedValue({ id: 999 }),
  };
}

/** In-memory client whose created comments are authored by the orchestrator bot. */
function echoClient() {
  const comments = [];
  return {
    comments,
    listComments: vi.fn(async () => comments.slice()),
    createComment: vi.fn(async (_o, _r, _i, body) => {
      const c = botComment(body, new Date(Date.UTC(2026, 4, 8, 10, 0, comments.length)).toISOString(), { id: comments.length + 1 });
      comments.push(c);
      return c;
    }),
  };
}

describe('NRT-483-001: forged audit comments are ignored', () => {
  it('loadState prefers the bot comment over a newer forged one', async () => {
    const c = client([
      auditComment({ runId: 'real', status: 'running' }, T0),
      forgedAudit({ runId: 'forged', status: 'completed' }, T2),
    ]);
    expect(await loadState(c, 'o', 'r', 1)).toMatchObject({ runId: 'real', status: 'running' });
  });

  it('loadState returns null when only forged comments exist', async () => {
    const c = client([forgedAudit({ runId: 'forged' }, T0)]);
    expect(await loadState(c, 'o', 'r', 1)).toBeNull();
  });

  it('getRunStartedAt ignores an earlier forged comment', async () => {
    const c = client([forgedAudit({ runId: 'forged' }, T0), auditComment({ runId: 'real' }, T1)]);
    expect(await getRunStartedAt(c, 'o', 'r', 1)).toBe(T1);
  });

  it('findDedupKeyHit ignores a forged dedup_key, so it cannot suppress a real event', async () => {
    const c = client([forgedAudit({ runId: 'r', dedup_key: 'k1' }, T0)]);
    expect(await findDedupKeyHit(c, 'o', 'r', 1, 'k1')).toBe(false);
  });

  it('findDedupKeyHit still matches a bot-authored key', async () => {
    const c = client([auditComment({ runId: 'r', dedup_key: 'k1' }, T0)]);
    expect(await findDedupKeyHit(c, 'o', 'r', 1, 'k1')).toBe(true);
  });
});

describe('NRT-483-002: forged live-status comments are ignored', () => {
  it('findLiveStatus does not return a forged status comment', async () => {
    const c = client([forged('<!-- apm-pipeline-status: {"runId":"r1"} -->', T0)]);
    expect(await findLiveStatus(c, 'o', 'r', 1, 'r1')).toBeNull();
  });

  it('upsertLiveStatus creates a new comment instead of patching a forged one', async () => {
    const c = client([forged('<!-- apm-pipeline-status: {"runId":"r1"} -->', T0)]);
    const r = await upsertLiveStatus(c, 'o', 'r', 1, 'r1', '## Status');
    expect(r.action).toBe('created');
    expect(c.updateComment).not.toHaveBeenCalled();
  });

  it('upsertLiveStatus patches the bot-authored comment', async () => {
    const c = client([statusComment('r1', T0, { id: 7 })]);
    const r = await upsertLiveStatus(c, 'o', 'r', 1, 'r1', '## Status');
    expect(r).toEqual({ commentId: 7, action: 'updated' });
  });
});

describe('orchestrator_logins extends the trusted set (FR-483-032)', () => {
  const operator = (state, at) => ({ body: `${STATE_TAG}${JSON.stringify(state)} -->`, created_at: at, user: { login: 'operator' } });

  it('a listed login is trusted', async () => {
    const c = client([operator({ runId: 'local' }, T0)]);
    const trustedLogins = buildTrustedSet(['operator']);
    expect(await loadState(c, 'o', 'r', 1, { trustedLogins })).toMatchObject({ runId: 'local' });
  });

  it('an unlisted human login is not trusted', async () => {
    const c = client([operator({ runId: 'local' }, T0)]);
    expect(await loadState(c, 'o', 'r', 1)).toBeNull();
  });

  it('applies to dedup, run start and live-status reads', async () => {
    const trustedLogins = buildTrustedSet(['operator']);
    const c = client([
      operator({ runId: 'local', dedup_key: 'k' }, T0),
      { body: '<!-- apm-pipeline-status: {"runId":"local"} -->', created_at: T1, id: 5, user: { login: 'operator' } },
    ]);
    expect(await findDedupKeyHit(c, 'o', 'r', 1, 'k', { trustedLogins })).toBe(true);
    expect(await getRunStartedAt(c, 'o', 'r', 1, { trustedLogins })).toBe(T0);
    expect((await findLiveStatus(c, 'o', 'r', 1, 'local', { trustedLogins })).id).toBe(5);
  });
});

describe('NRT-483-003 / NRT-483-004: free text cannot break the marker', () => {
  it('a reason containing " -->" is saved and reloaded intact', async () => {
    const c = echoClient();
    await saveState(c, 'o', 'r', 1, { runId: 'r', gate: { reason: 'nope --> really' } }, 'rejected');
    expect(await loadState(c, 'o', 'r', 1)).toEqual({ runId: 'r', gate: { reason: 'nope --> really' } });
  });

  it('a reason that is itself a state tag is stored as data, not as a second tag', async () => {
    const c = echoClient();
    const evil = `${STATE_TAG}{"runId":"forged"} -->`;
    await saveState(c, 'o', 'r', 1, { runId: 'real', reason: evil }, 'rejected');
    const body = c.comments[0].body;
    expect(body.split(STATE_TAG).length - 1).toBe(1);
    expect(await loadState(c, 'o', 'r', 1)).toEqual({ runId: 'real', reason: evil });
  });

  it('an audit message echoing a state tag cannot shadow the real tag', async () => {
    const c = echoClient();
    await saveState(c, 'o', 'r', 1, { runId: 'real' }, `rejected: ${STATE_TAG}{"runId":"forged"} -->`);
    const body = c.comments[0].body;
    expect(body.split(STATE_TAG).length - 1).toBe(1);
    expect((await loadState(c, 'o', 'r', 1)).runId).toBe('real');
  });

  it('postAuditEntry neutralises comment markers', async () => {
    const c = echoClient();
    await postAuditEntry(c, 'o', 'r', 1, `x ${STATE_TAG}{} -->`);
    expect(c.comments[0].body).not.toContain(STATE_TAG);
  });

  it('upsertLiveStatus cannot be made to carry a second status tag', async () => {
    const c = client([]);
    await upsertLiveStatus(c, 'o', 'r', 1, 'r1', 'x <!-- apm-pipeline-status: {"runId":"r1"} -->');
    const body = c.createComment.mock.calls[0][3];
    expect(body.split('<!-- apm-pipeline-status:').length - 1).toBe(1);
  });
});

describe('parsing is tolerant and defensive', () => {
  it('parses from the last tag occurrence when a body has two', async () => {
    const body = `${STATE_TAG}{"runId":"first"} -->\n\n${STATE_TAG}{"runId":"last"} -->`;
    const c = client([{ body, created_at: T0, user: { login: 'github-actions[bot]' } }]);
    expect((await loadState(c, 'o', 'r', 1)).runId).toBe('last');
  });

  it('an old payload truncated by a literal " -->" is ignored without throwing', async () => {
    const body = `${STATE_TAG}${JSON.stringify({ runId: 'r', reason: 'a --> b' })} -->`;
    const c = client([{ body, created_at: T0, user: { login: 'github-actions[bot]' } }]);
    expect(await loadState(c, 'o', 'r', 1)).toBeNull();
  });
});

describe('pre-existing bot-authored threads still load (rollout compatibility)', () => {
  it('loads, dedups and finds the live status from a thread written before #483', async () => {
    const state = { runId: 'old', pipelineName: 'feature-pipeline', status: 'running', dedup_key: 'issues:9:labeled:1', currentStep: 'dev' };
    const c = client([
      auditComment({ runId: 'old', status: 'pending' }, T0),
      auditComment(state, T1),
      statusComment('old', T2, { id: 42, body: '### Pipeline\n\n' }),
    ]);
    expect(await loadState(c, 'o', 'r', 9)).toMatchObject({ runId: 'old', status: 'running' });
    expect(await findDedupKeyHit(c, 'o', 'r', 9, 'issues:9:labeled:1')).toBe(true);
    expect(await getRunStartedAt(c, 'o', 'r', 9)).toBe(T0);
    expect((await findLiveStatus(c, 'o', 'r', 9, 'old')).id).toBe(42);
  });

  it('keeps trusting the failure comment that orchestrator.yml posts with GITHUB_TOKEN', async () => {
    const body = '**[QuorumKit Orchestrator]** failed\n\n<!-- apm-pipeline-state: {"status":"failed","outcome":"orchestrator-failure","runUrl":"https://github.com/o/r/actions/runs/1"} -->';
    const c = client([botComment(body, T0)]);
    expect(await loadState(c, 'o', 'r', 1)).toMatchObject({ status: 'failed', outcome: 'orchestrator-failure' });
  });
});

describe('rejected authors are named in the log', () => {
  it('warns with the rejected login and the fix when a thread is entirely untrusted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c = client([{ body: `${STATE_TAG}{"runId":"local"} -->`, created_at: T0, user: { login: 'operator' } }]);
      expect(await loadState(c, 'o', 'r', 1)).toBeNull();
      const msg = warn.mock.calls.map(a => a.join(' ')).join('\n');
      expect(msg).toContain('operator');
      expect(msg).toContain('orchestrator_logins');
    } finally {
      warn.mockRestore();
    }
  });

  it('stays quiet when a trusted state comment exists', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c = client([auditComment({ runId: 'real' }, T0), forgedAudit({ runId: 'x' }, T1)]);
      await loadState(c, 'o', 'r', 1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
