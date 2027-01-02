/**
 * neutralise.js
 * Keeps free text inside audit and status comments from closing, truncating or
 * impersonating the hidden state markers (FR-483-031).
 */

/**
 * JSON.stringify with `<`, `>` and `&` written as JSON unicode escapes. The result is still valid
 * JSON, so any reader that uses JSON.parse is unaffected, but ` -->` and the tag prefix can no
 * longer appear inside the payload.
 */
export function serialiseJson(value) {
  return JSON.stringify(value).replace(/[<>&]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * Make human-readable text safe to place in a comment body next to a marker: raw comment
 * delimiters become HTML entities, so a comment body can only contain a state tag that the
 * orchestrator wrote itself.
 */
export function neutraliseText(text) {
  return String(text ?? '').replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;');
}

/** Escape a value for a single markdown table cell. Empty values render as an em dash. */
export function escapeCell(value) {
  const s = String(value ?? '');
  if (s === '') return '—';
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/@/g, '&#64;')
    .replace(/\r?\n/g, ' ');
}
