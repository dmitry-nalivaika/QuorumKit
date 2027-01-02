import { STATE_TAG } from '../../orchestrator/state-manager.js';

export const BOT_LOGIN = 'github-actions[bot]';

/** Author object as returned by the GitHub API for comments posted with GITHUB_TOKEN. */
export const bot = Object.freeze({ login: BOT_LOGIN });

export function botComment(body, created_at, extra = {}) {
  return { body, created_at, user: { login: BOT_LOGIN }, ...extra };
}

/** Audit comment in the plain `JSON.stringify` wire format written before #483. */
export function auditComment(state, created_at, extra = {}) {
  return botComment(`${STATE_TAG}${JSON.stringify(state)} -->`, created_at, extra);
}

export function statusComment(runId, created_at, extra = {}) {
  const { body = '', ...rest } = extra;
  return botComment(`${body}<!-- apm-pipeline-status: {"runId":"${runId}"} -->`, created_at, rest);
}
