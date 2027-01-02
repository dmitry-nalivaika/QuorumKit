# Tasks: Pipeline Run View — Slice 1 (Tracker, Job Summary, Payload Hardening)

**Issue**: #483 | **Branch**: `483-pipeline-run-view-stage-by-stage-visibil`
**Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md) | **ADR**: [ADR-483](../../docs/architecture/adr-483-pipeline-run-view.md) (incl. Addendum 2)

Every task is TDD: write the test, see it fail (red), make it pass with the minimum change (green), refactor, commit atomically. Paths are relative to the repo root. Tests live in `engine/tests/`, code in `engine/orchestrator/`. Run tests with `cd engine && npm test`.

Tasks run in the listed order. Hardening (T002 to T005) lands before any display work, as ADR-483 requires. The schema change (T003) and the author filter (T004) ship together.

## Phase 1: Test groundwork

- [x] T001 Add `engine/tests/helpers/comments.js` with builders for bot-authored audit, status and plain comments (`user: { login: 'github-actions[bot]' }`). Migrate every existing suite that builds `{ body, created_at }` comments. Refactor only: the full suite stays green before and after. (Plan finding 4)

## Phase 2: Payload hardening (FR-483-031, FR-483-032; NRT-483-001 to 004)

- [x] T002 `engine/orchestrator/neutralise.js` with `serialiseJson`, `neutraliseText`, `escapeCell`. Tests first in `engine/tests/neutralise.test.js`: a reason containing ` -->` survives a `JSON.parse` round trip; text starting with the state-tag prefix is neutralised and recoverable as display text; `<`, `>` and `&` become JSON unicode escapes and still parse; human-line text cannot contain a raw tag prefix; table cells escape `|`, newlines and `@` mentions.
- [ ] T003 [P] Trusted authors and schema. Tests first in `engine/tests/trusted-authors.test.js` and `engine/tests/identity-registry.test.js`: default set is `github-actions[bot]`; absent or empty `orchestrator_logins` leaves it unchanged; extras are added case-insensitively; a human login is not trusted unless listed; the schema accepts an optional array of unique non-empty strings and rejects other types. Implement `engine/orchestrator/trusted-authors.js`, the `orchestrator_logins` property in `engine/orchestrator/schemas/agent-identities.schema.json`, and `orchestratorLogins` in `loadIdentities`. Add a commented example to `src/agent-identities.yml` with the list empty.
- [ ] T004 `engine/orchestrator/state-manager.js` hardening. Tests first in `engine/tests/state-manager-hardening.test.js`: NRT-483-001 forged audit comment ignored by `loadState`, `getRunStartedAt` and `findDedupKeyHit`; NRT-483-002 forged status comment ignored and a new live-status comment created; a pre-existing bot-authored thread in the current wire format still loads; a human audit line containing the tag prefix cannot shadow the real tag; a body with two tag occurrences parses from the last; the `orchestrator.yml` failure comment shape stays trusted. Implement: write through `serialiseJson` and `neutraliseText`, trusted filter on every read, trailing `{ trustedLogins }` option, last-occurrence parse.
- [ ] T005 `engine/orchestrator/timeline-reconstructor.js`. Tests first in `engine/tests/timeline-reconstructor.test.js`: forged comment ignored; new optional fields (`started_at`, `agent_run_url`, `artifacts`, `gate`, `iterations`, `totalSteps`) carried when present and `null` when absent; step entries keep their existing keys; top level gains `latest` (update the empty-case `toEqual` to include `latest: null`). Thread `orchestratorLogins` from `main()` through `runOrchestrator` into all state-manager calls in `engine/orchestrator/index.js`.

## Phase 3: Audit payload capture (FR-483-003, FR-483-006)

- [ ] T006 `engine/orchestrator/index.js` payload fields. Tests first in `engine/tests/index-v2.test.js` and `engine/tests/reconciler-378.test.js`: stage dispatch records `started_at`; the `workflow_run` handler and the reconciler record `agent_run_url`; an `apm-msg` `pr` and `branch` become `artifacts[]` entries of kind `pr` and `branch`; a run whose payloads lack these fields still processes. `gate` is reserved and not written.

## Phase 4: Tracker projection and rendering (FR-483-001 to 004, 034; US-1)

- [ ] T007 `engine/orchestrator/tracker.js` projection. Tests first in `engine/tests/tracker.test.js`: every state in the plan's mapping table including `pending`, `paused`, `cancelled`; `timed-out` and `loop-budget-exceeded` shown as `failed` with the stored status as reason; `awaiting-approval` shown as `waiting-for-human`; `skipped` derived from a fixture pipeline with a bypass transition; rework path and loop-budget consumption from `iterations`, `totalSteps` and the merged budget; v1 payload; old v2 payload rendering `—`; identical output for identical input with a fixed `now`; the module imports no I/O module and reads no clock.
- [ ] T008 `engine/orchestrator/tracker.js` rendering and size limit. Tests first in `engine/tests/tracker-render.test.js`: table snapshot with columns stage, state, duration, iteration, runtime, run link, artifact; cell escaping; only `https` links rendered; a maximum-budget run with long summaries stays under 65,536 characters once the disclaimer and marker are added, keeps the newest state and failure evidence, and collapses older rework iterations into one summary line; output is byte-identical on a retry.

## Phase 5: Sinks (FR-483-005, 026, 033; US-4)

- [ ] T009 Wire `persistV2` to the renderer. Tests first in `engine/tests/index-v2.test.js`: the audit comment is written before the display; a throwing render or live-status write leaves the audit intact and does not fail the run; one live-status comment is updated in place across transitions; one `listComments` result is reused for timeline and live-status lookup.
- [ ] T010 `engine/orchestrator/job-summary.js` and the `main()` call. Tests first in `engine/tests/job-summary.test.js`: appends the tracker to a temporary `GITHUB_STEP_SUMMARY` file; no-op when the variable is unset; a write failure is non-fatal; the markdown equals the issue comment body; skipped for `schedule.reconcile`.
- [ ] T011 Replay test in `engine/tests/worked-example.test.js`: replay a full run from the audit comments alone after a simulated failed display write and assert the same tracker as an uninterrupted run.

## Phase 6: Agent-run summary, docs, build (FR-483-026)

- [ ] T012 Rebuild `engine/dist/index.js` (`cd engine && npm run build`). Update `docs/PIPELINES.md` (tracker, trusted authors, `orchestrator_logins`, and the sentence saying a step is skipped unless its `condition` is true, which the engine does not evaluate) and `docs/AGENT_INVOCATION.md` (troubleshooting for a rejected login). Run `markdown-link-check --config .markdown-link-check.json` on every changed `.md`. `engine-build-gate` and `verify-mirror` pass locally.
- [ ] T013 `agent-report.cjs` Job Summary, in `.github/scripts/agent-report.cjs` and `src/.github/scripts/agent-report.cjs` together. Tests first in `engine/tests/agent-report.test.js`: on `start`, `complete` and `fail`, with `GITHUB_STEP_SUMMARY` set, the live-status comment body is appended when its author is `github-actions[bot]`; a forged comment from another author is ignored; no-op when the variable is unset; failure is non-fatal; the two script copies are identical; a parity test pins the bot-login constant against `trusted-authors.js`.

## Phase 7: Handoff

- [ ] T014 Full suite and coverage at or above 80% lines (`cd engine && npm run test:coverage`); lint and format; `git diff --name-only --diff-filter=AM origin/main...HEAD -- '*.md'` through `markdown-link-check`; no secrets; PR description from `.github/pull_request_template.md`, noting that `/speckit-*` commands were unavailable and the plan and tasks were written manually. Mark the PR ready only after every box above is checked.

## Dependencies

```text
T001 -> T002..T005 (fixtures)   T002,T003 -> T004 -> T005 -> T006
T005 -> T007 -> T008 -> T009 -> T010 -> T011
T003 -> T013 (bot-login parity)   T009,T010,T013 -> T012 -> T014
```

T003 can run in parallel with T002. T013 can start once T003 exists.

## Out of this slice

Gates (FR-483-007 to 018), run controls (019 to 023), PR mirror (025), board index (027, 028, 035), and NRT-483-005 to 007. The spec already carries the BA Agent's amendments (`pending` in FR-483-002, artifacts from `pr` and `branch` in FR-483-003). Evaluating `condition` is issue #486. NRT-483-007 (repeated unauthorised commands) also belongs to slice 2.
