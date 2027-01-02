/**
 * trusted-authors.js
 * Which comment authors may write the audit and live-status channels (FR-483-032, ADR-483 Addendum).
 * The default is the Actions bot; `orchestrator_logins` in src/agent-identities.yml extends it for
 * local mode and self-hosted identities. A human login is never trusted implicitly.
 */

export const DEFAULT_TRUSTED_LOGINS = Object.freeze(['github-actions[bot]']);

/**
 * @param {string[]|null|undefined} [orchestratorLogins]
 * @returns {Set<string>} lower-cased logins
 */
export function buildTrustedSet(orchestratorLogins) {
  const set = new Set(DEFAULT_TRUSTED_LOGINS);
  for (const login of orchestratorLogins ?? []) set.add(String(login).toLowerCase());
  return set;
}

const DEFAULT_SET = buildTrustedSet();

export function isTrustedAuthor(comment, trusted = DEFAULT_SET) {
  const login = comment?.user?.login;
  return typeof login === 'string' && trusted.has(login.toLowerCase());
}

export function trustedComments(comments, trusted = DEFAULT_SET) {
  return (comments ?? []).filter(c => isTrustedAuthor(c, trusted));
}
