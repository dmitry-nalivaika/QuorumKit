# Tasks: Dashboard Copilot Initial Prompt Delivery

**Issue**: #325
**Spec**: [spec.md](spec.md)
**Plan**: [plan.md](plan.md)

## Investigation

- [x] T001 Confirm the issue-specific branch, spec, and spec checklist gate.
- [x] T002 Trace the dashboard invocation, bridge installation, and prompt handoff.
- [x] T003 Confirm the install-path mismatch: the server used `apm-copilot-bridge`, while the packaged extension is `quorumkit-copilot-bridge`.

## Regression Tests (write and verify red before implementation)

- [x] T004 Test that the server resolves the packaged bridge directory and uses invocation-specific context/workspace paths in `engine/tests/dashboard-invoke-copilot.test.js`.
- [x] T005 Test one successful prompt submission per invocation, distinct invocation contexts, and surfaced delivery failures in `engine/tests/bridge-submit-prompt.test.js`.
- [x] T006 Run the focused regression tests before the fix and confirm they fail.

## Implementation

- [x] T007 Correct the bridge install source and bump its package version in `engine/dashboard/server.js` and `engine/dashboard/extensions/quorumkit-copilot-bridge/package.json`.
- [x] T008 Write each prompt context beside its unique VS Code workspace in `engine/dashboard/server.js`.
- [x] T009 Make the bridge load the context for the active workspace and deduplicate successful delivery in `engine/dashboard/extensions/quorumkit-copilot-bridge/extension.js`.
- [x] T010 Treat clipboard-only fallback as failed delivery and show actionable Copilot Chat errors in `engine/dashboard/extensions/quorumkit-copilot-bridge/extension.js`.
- [x] T011 Surface bridge install, context-write, and workspace-launch failures without claiming successful prompt delivery in `engine/dashboard/server.js`.

## Verification

- [x] T012 Run focused bridge and dashboard regression tests; confirm all pass.
- [x] T013 Run the complete engine test suite and resolve any regressions.
- [x] T014 Run Markdown link validation for changed specification artifacts.
- [x] T015 Review the final diff and confirm non-Copilot behavior and request/response body shapes remain unchanged.
- [x] T016 Obtain an independent Security Agent re-review of the invocation-capability and origin-validation remediation after it is included in the PR.

Manual Copilot UI smoke testing was not run; it requires a live VS Code/Copilot Chat host.

## Review Follow-up: Stale Bridge Installation Marker

- [x] T017 Add a regression test for a current-version marker with the bridge absent from VS Code.
- [x] T018 Verify the installed extension version before trusting the marker; reinstall and verify before reporting success.
- [x] T019 Run the focused bridge-install, bridge-submit, and dashboard invocation regressions.
