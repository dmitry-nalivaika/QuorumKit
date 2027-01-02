# Implementation Plan: Pipeline Run View — Slice 1 (Tracker, Job Summary, Payload Hardening)

**Branch**: `483-pipeline-run-view-stage-by-stage-visibil` | **Date**: 2027-01-02 | **Spec**: [spec.md](./spec.md)
**Architecture**: [ADR-483](../../docs/architecture/adr-483-pipeline-run-view.md) (Accepted, incl. the orchestrator-identity addendum)
**Scope of this plan**: delivery **slice 1** only (ADR-483 decisions 1, 2, 8). Slices 2–4 are listed under [Later slices](#later-slices-and-carried-architect-concerns) so their constraints are not lost, but they get their own plan updates.

## Summary

Slice 1 turns the five-bullet live-status comment into a stage-by-stage tracker and closes the audit-channel forgery gap before any gate ships.

- A pure `renderTracker(timeline, pipelineDef)` projection (no I/O) built on `timeline-reconstructor.js`, written to the issue live-status comment and to `$GITHUB_STEP_SUMMARY`.
- Additive, optional audit fields (`started_at`, `agent_run_url`, `artifacts[]`, reserved `gate`) that readers tolerate when absent.
- Hardening: free-text neutralisation on every write, and a trusted-author filter on every audit and live-status read, with the `orchestrator_logins` extension and its schema change landing together.

In scope: FR-483-001 to 006, 026, 031 to 034, NRT-483-001 to 004, US-1, and the issue/Actions halves of US-4. Out of this slice: gates (FR-007 to 018), run controls (019 to 023), PR mirror (025), board index (027, 028, 035).

## Findings from the code that shape this plan

Each was checked in the current tree, not assumed.

1. **The audit has no per-stage record.** v2 state carries `currentStep`, `status`, `iterations`, `totalSteps` and the last `outcome`, one audit comment per transition. Per-stage state, duration and rework path must be derived by replaying the transitions in order. `timeline-reconstructor.js` keeps only a subset of fields today.
2. **`condition:` is never evaluated by the engine.** It is in the schema and in `docs/PIPELINES.md`, but no engine code reads it. `architect` therefore always runs today. A stage is only ever "skipped" if a transition bypasses it. The tracker must derive `skipped`; it cannot read it. Decided: derive (Addendum 2).
3. **The human audit line can carry the state tag.** `saveState` builds `**[QuorumKit Orchestrator]** ${auditMessage}` ahead of the JSON tag, and reads match on `body.includes(STATE_TAG)` and `indexOf(STATE_TAG)`. A future `/reject <reason>` echoed into `auditMessage` could place a forged tag before the real one. Escaping only the JSON is not enough; the human line needs the same neutralisation.
4. **Existing test fixtures have no `user` field.** `state-manager.test.js`, `timeline-reconstructor.test.js` and at least ten other suites build comments as `{ body, created_at }`. The author filter will fail all of them. They need a shared fixture helper, not a per-file patch.
5. **Agent workflows cannot import engine code.** Agent runs are `copilot-agent-*.yml` and `agent-*.yml` (about 13 plus 13 in `src/`), which call `.github/scripts/agent-report.cjs`. The renderer lives in the engine action bundle. Decided (Addendum 2): `agent-report.cjs` appends the live-status comment body to the step summary. No workflow edits.
6. **`apm-msg` has no artifact field.** The schema carries `pr`, `branch`, `payload`, `usage`. "Produced artifact" must come from `pr` and `branch` unless the protocol changes, which the spec puts out of scope. Decided: accept `pr` and `branch` only (Addendum 2).
7. **FR-483-002 has no state for a stage not yet reached.** The listed set omits it. The tracker needs one. Decided: add `pending` (Addendum 2).
8. **Some engine statuses map to no spec state.** `timed-out`, `loop-budget-exceeded` and `awaiting-approval` are stored statuses with no matching tracker vocabulary. Decided: show as `failed` with the stored status as reason (Addendum 2).

## Technical Context

**Language/Version**: Node.js 20, ESM (`engine/orchestrator/*.js`); CommonJS for `.github/scripts/*.cjs`
**Primary Dependencies**: none added (Constitution §VII). Existing `ajv`, `js-yaml`, `vitest`.
**Storage**: GitHub issue comments only (audit channel authoritative, live-status derived)
**Testing**: `vitest` in `engine/orchestrator`, tests in `engine/tests/`; `npm test` from `engine/`
**Target Platform**: GitHub Actions runner (engine action bundle `engine/dist/index.js`, built with `ncc`) and local mode
**Project Type**: library plus GitHub Action
**Performance Goals**: no extra API round trips beyond one `listComments` per persisted transition (reuse the list for the audit read, the timeline and the live-status lookup)
**Constraints**: rendered comment at most 65,536 characters (FR-034); Job Summary well under the 1 MiB step limit; renderer has no I/O and no clock reads (time is an injected input)
**Coverage threshold**: 80% lines (`engine/orchestrator/vitest.config.js`); new modules target at least 90%

## Constitution Check

*Required before any code. Re-checked after design.*

| Rule | How this plan satisfies it |
|------|---------------------------|
| No direct commits to main | Feature branch `483-pipeline-run-view-stage-by-stage-visibil`; draft PR `[WIP] 483 …` with `Closes #483` after the first commit |
| Tests before implementation | TDD per task: red test committed or shown failing before each implementation change (see [Work breakdown](#work-breakdown-tdd-order)) |
| No hardcoded secrets | None introduced. Uses the existing `GITHUB_TOKEN`; the default trusted login `github-actions[bot]` is an identity, not a credential |
| Input validation at boundaries | Validated at: audit/status comment bodies (author filter, JSON parse in try/catch, unknown fields ignored); `agent-identities.yml` (`orchestrator_logins` via `agent-identities.schema.json`); URL fields (`agent_run_url` accepted only as `https://` GitHub URLs before rendering as links); all free text neutralised on write and escaped on render |
| Data access scoping | No user auth in this slice. Reads are scoped to comments by the trusted orchestrator login set (FR-483-032). No new token scope; `orchestrator.yml` already holds `issues: write`; Job Summary needs none |
| Coverage threshold | 80% required (repo `vitest` threshold); unit tests for every new module plus integration tests through `runOrchestrator` and a worked-example replay |
| §I Agent-first | Tracker and summaries are machine-derivable from the audit; no human-only step added |
| §II NNN traceability | Issue #483, spec dir, branch, ADR-483 already aligned |
| §III Spec-before-code | Spec exists, architect approved, no clarification markers. Gaps found while planning are raised as questions, not silently resolved |
| §IV Dual-AI | Engine and the `agent-report.cjs` footprint path are runtime-agnostic. The agent-run summary is written by `agent-report.cjs`, so no workflow file changes and both `copilot-agent-*` and `agent-*` variants behave the same |
| §V Zero-config | Default trusted set needs no edit. `orchestrator_logins` is optional, documented, empty by default. No change to the installed layout for existing repos |
| §VI Auditable | Audit channel stays append-only and authoritative; display is best-effort after it |
| §VII YAGNI | No new dependency, no new workflow in this slice, no new comment type beyond the existing live-status |
| §VIII Orchestrator control plane | Tracker is a declarative projection; routing unchanged; no state outside GitHub |
| §IX Dashboard read-only | Dashboard untouched. `server.js` does not parse the state tag, so no dashboard change is required |

**Result**: no violations, no Complexity Tracking entries. Open questions below need Architect answers before the dependent phases, not before phase 1.

## Design

### New and changed files

```text
engine/orchestrator/
├── trusted-authors.js          NEW  trusted login set + isTrustedAuthor (pure)
├── neutralise.js               NEW  serialiseJson, neutraliseText, escapeCell (pure)
├── tracker.js                  NEW  projectTracker + renderTracker (pure, no I/O)
├── job-summary.js              NEW  writeJobSummary: fetch, reconstruct, render, append (I/O shell)
├── state-manager.js            CHG  neutralise on write; trusted filter on all reads; optional trustedLogins arg
├── timeline-reconstructor.js   CHG  trusted filter; carry new optional fields; expose `latest`
├── identity-registry.js        CHG  loadIdentities returns orchestratorLogins
├── index.js                    CHG  thread trustedLogins; richer persistV2; capture run url/artifacts; call writeJobSummary
└── schemas/agent-identities.schema.json  CHG  optional orchestrator_logins
src/agent-identities.yml        CHG  commented example only (default list stays empty)
engine/dist/index.js            REBUILD  ncc bundle; engine-build-gate must pass
engine/tests/                   NEW/CHG  see test plan
docs/PIPELINES.md, docs/AGENT_INVOCATION.md   CHG  tracker, trusted authors, troubleshooting
```

`src/` is the source of truth (ADR-006). Root `.github/` and `src/.github/` mirrors are edited together for the `agent-report.cjs` change, and `verify-mirror` must pass.

### Payload additions (ADR-483 decision 2)

All optional; absent means `—`.

| Field | Written by | Source |
|-------|-----------|--------|
| `started_at` | `persistV2` when a stage is dispatched | orchestrator clock at dispatch |
| `agent_run_url` | workflow_run handler, reconciler | `payload.workflow_run.html_url`; `findAgentRun` result `html_url` |
| `artifacts[]` (`{kind, ref}`) | outcome handler | `apm-msg` `pr` → `{kind:'pr'}`, `branch` → `{kind:'branch'}`  |
| `gate` | reserved, not written in slice 1 | shape fixed in ADR decision 2; reader tolerates it |

`persistV2` writes each value once per stage entry. A later audit entry for the same stage repeats nothing it does not know.

### Hardening (ADR-483 decision 8)

**Write side (`neutralise.js`).**

- `serialiseJson(obj)` = `JSON.stringify(obj)` with `<` replaced by `\u003c`, `>` by `\u003e` and `&` by `\u0026` (JSON unicode escapes). The result is still valid JSON, so old engines and `JSON.parse` read it unchanged. The sequence ` -->` and the tag prefix cannot occur in the payload.
- `neutraliseText(s)` for every human-readable line that embeds user or agent text (`auditMessage`, live-status body, summary): replaces `<!--` and `-->` with HTML entities, so the string `<!-- apm-pipeline-state:` can never appear in a comment body except as the real tag. Closes finding 3.
- `escapeCell(s)` for markdown table cells: escapes `|`, collapses newlines, neutralises `@` mentions and HTML.

**Read side (`trusted-authors.js`).**

- `DEFAULT_TRUSTED_LOGINS = ['github-actions[bot]']`, compared case-insensitively against `comment.user.login`, as `identity-registry.js` does.
- `buildTrustedSet(orchestratorLogins = [])` returns default plus extras. Absent or empty list leaves the default unchanged (FR-032). A human login is never implied.
- Applied in `loadState`, `getRunStartedAt`, `findDedupKeyHit`, `findLiveStatus`, `upsertLiveStatus`, `reconstructTimeline`. A forged dedup key would otherwise suppress a legitimate event, so the dedup read is filtered too.
- Functions take a trailing `{ trustedLogins }` option, defaulting to the default set. `runOrchestrator` gains an `orchestratorLogins` parameter (same dependency-injection style as `identities`); `main()` passes `identityReg.orchestratorLogins`. No module-level mutable state.

**Schema.** `agent-identities.schema.json` gains an optional `orchestrator_logins` (array of non-empty strings, unique). `additionalProperties: false` stays. `loadIdentities` returns `orchestratorLogins` (lower-cased). Schema and filter land in the same commit group (ADR addendum rollout order).

**Compatibility gate.** A regression test loads a pre-existing `github-actions[bot]` audit thread (a recorded fixture in the current wire format) and proves state, dedup and live-status all still resolve. A second case covers an old payload that was truncated by a literal ` -->`: it must be ignored without crashing. The orchestrator failure comment posted from `orchestrator.yml` (`apm-pipeline-state` written by `gh` under `GITHUB_TOKEN`) is authored by `github-actions[bot]` and stays trusted; a test pins that.

### Stage projection (`tracker.js`)

`projectTracker(timeline, pipelineDef, { now })` returns `{ run, stages[], rework[], budget }`. `renderTracker` formats it. Both are pure; `now` is injected so a running stage's elapsed time is deterministic.

Per-stage state, derived by replaying `timeline.steps` against the declaration order of `pipelineDef.steps`:

| Tracker state | Derivation |
|---------------|-----------|
| `done` | stage left by a transition, or run `completed` with the stage as last step and outcome `success` |
| `running` | `currentStep == stage` and stored status `running` or `awaiting-agent` |
| `waiting-for-human` | `currentStep == stage` and stored status `awaiting-approval` (stored value is unchanged; labels unchanged) |
| `failed` | `currentStep == stage` and status `failed`, `timed-out` or `loop-budget-exceeded`; the specific status is shown as the reason  |
| `skipped` | never entered, and either the run is terminal or a later-declared stage has been entered (finding 2) |
| `pending` | never entered and the run is still active and no later stage has been entered  |
| `paused`, `cancelled` | rendered if the stored run status is `paused` or `cancelled`; written only from slice 4, but the projection accepts them now so it never has to be re-released |

Columns: stage, state, duration, iteration, runtime, run link, artifact. Duration is `started_at` to the next transition's timestamp, falling back to audit comment `created_at` for pre-#483 runs. Missing values render `—` (FR-003).

Loop budget (FR-004): consumed `iterations` per edge against `max_iterations_per_edge`, `totalSteps` against `max_total_steps`, and elapsed against `max_wallclock_minutes`, using `mergeBudget(pipeline.loopBudget)`. Rework paths come from backward edges in `iterations` (`qa->dev ×2`).

v1 runs: projection reads `state.steps[i].status` (`completed`, `running`, `awaiting-agent`, `pending`, `failed`) and renders the same table with `—`. The v1 execution path is not touched (FR-009).

### Size limit (FR-034)

Render in priority order: header and run status, current and failed stages, budget line, remaining stages, then rework history newest first. Budget is 60,000 characters of body, leaving room for the disclaimer and marker that `upsertLiveStatus` appends. When over budget, oldest rework iterations collapse into one line (`N earlier rework iterations collapsed`). Newest state and failure evidence are never dropped. A test runs a maximum-budget pipeline with long summaries and asserts both the bound and that the marker survives. Output is deterministic, so a retried write is byte-identical.

### Sinks and failure handling

- `persistV2`: audit comment first (unchanged order), then labels, then one `listComments` reused for timeline and live-status lookup, then `upsertLiveStatus(renderTracker(...))`. Failure to render or write is caught, warned and never rethrown. This keeps FR-005 and FR-033 by construction. The existing `typeof client.updateComment === 'function'` guard stays.
- `writeJobSummary` (I/O shell, separate from the pure renderer): reads comments, reconstructs, renders, appends to the file named by `GITHUB_STEP_SUMMARY`. No-op when the variable is unset (local mode, tests). Failure is warned only.
- The orchestrator job calls it from `main()` after `runOrchestrator`, for events that carry an issue number. `schedule.reconcile` has none and is skipped.
- Agent runs: `agent-report.cjs` (`start`, `complete`, `fail`) appends the body of the run's live-status comment to `GITHUB_STEP_SUMMARY` when the comment's author is `github-actions[bot]`. Non-fatal. No second renderer; the summary shows the tracker as of the last orchestrator update. Both `.github/scripts/` and `src/.github/scripts/` copies are edited together, and a parity test pins the bot-login constant against `trusted-authors.js`.

## Work breakdown (TDD order)

Each task is red, green, refactor, atomic commit. Hardening and the schema change go first, as ADR-483 requires.

| # | Task | Tests written first |
|---|------|--------------------|
| 1 | Shared test helper `engine/tests/helpers/comments.js` (bot-authored audit/status comment builders); migrate existing suites | existing suites still green (refactor only) |
| 2 | `neutralise.js` | NRT-483-003 and 004 unit cases: ` -->` in a reason, state-tag prefix in text, round-trip through `JSON.parse`, `<`/`>`/`&` escaping, text neutralisation |
| 3 | `trusted-authors.js` + schema + `loadIdentities` `orchestratorLogins` | default set; empty and absent list unchanged; extras added; human not implicit; schema rejects non-array and empty strings |
| 4 | `state-manager.js` write and read hardening. Parse from the **last** tag occurrence, not the first (Architect amendment, defence in depth behind the author filter) | NRT-483-001 (forged audit ignored by `loadState`, `getRunStartedAt`, `findDedupKeyHit`), NRT-483-002 (forged status ignored, new comment created), pre-existing bot thread still loads, human-line tag injection cannot shadow the real tag, a body with two tag occurrences resolves to the last |
| 5 | `timeline-reconstructor.js` filter and new fields | forged comment ignored in reconstruction; new optional fields present and absent; existing shape preserved (the empty-case `toEqual` gains `latest: null`, see Risks) |
| 6 | Payload capture in `index.js` (`started_at`, `agent_run_url`, `artifacts[]`) | stage dispatch records `started_at`; workflow_run and reconcile paths record the URL; `apm-msg` `pr`/`branch` become artifacts; old payload without them still renders |
| 7 | `tracker.js` projection | every state in the table; bypass-transition skip; active-run pending; rework path and budget consumption; v1 payload; old v2 payload with `—`; determinism with fixed `now` |
| 8 | `tracker.js` rendering and size limit | table output snapshot; cell escaping; max-budget run under 65,536 with marker intact; collapse line; only `https` links |
| 9 | Wire `persistV2` to the renderer | audit written before display; display throwing does not fail the run and leaves the audit intact (FR-005, 033); single live-status comment updated in place |
| 10 | `job-summary.js` and `main()` call | writes to a temp `GITHUB_STEP_SUMMARY`; no-op when unset; write failure is non-fatal; identical markdown to the issue comment body |
| 11 | Replay test | worked-example run replayed from audit alone reproduces the same tracker after a simulated failed display write |
| 12 | Rebuild `engine/dist/index.js`; docs (`PIPELINES.md`, `AGENT_INVOCATION.md`, `orchestrator_logins` example); fix the `docs/PIPELINES.md` sentence that says a step is skipped unless its `condition` is true (the engine does not read `condition`); `markdown-link-check` on every changed `.md` | `engine-build-gate`, `verify-mirror` and link-check pass locally |
| 13 | Agent-run Job Summary in `agent-report.cjs` (`.github/scripts/` and `src/.github/scripts/` together): on `start`, `complete` and `fail`, when `GITHUB_STEP_SUMMARY` is set, append the run's live-status comment body if its author is `github-actions[bot]` | writes the summary for a bot-authored comment; ignores a forged comment from another author; no-op when the variable is unset; failure is non-fatal; both script copies identical; parity test pins the bot-login constant against `trusted-authors.js` |

## Test plan mapped to the spec

| Requirement | Covered by |
|-------------|-----------|
| FR-001 pure projection | task 7 and 8; a test asserts `tracker.js` imports no I/O module and reads no clock |
| FR-002 states | task 7 (all states, including the `pending` addition) |
| FR-003 columns and `—` | task 7, 8 |
| FR-004 budget and rework | task 7 |
| FR-005 audit first, display non-fatal | task 9 |
| FR-006 tolerant reader | task 5, 7 |
| FR-026 Job Summary | task 10 (orchestrator), task 13 (agent) |
| FR-031 neutralisation | task 2, 4; NRT-003, NRT-004 |
| FR-032 trusted authors | task 3, 4, 5; NRT-001, NRT-002 |
| FR-033 no loss on display failure | task 9, 11 |
| FR-034 size limit | task 8 |
| US-1 scenarios | tasks 7, 8, 11 |
| US-4 scenarios 1, 3, 4 | tasks 9, 10, 11 (scenario 2, the PR mirror, is slice 3) |

NRT-483-005 and 006 belong to slice 2.

## Decisions from the plan review (ADR-483 Addendum 2)

| # | Question | Decision | Effect |
|---|----------|----------|--------|
| Q1 | How does an agent run get the renderer? | `agent-report.cjs` appends the live-status comment body to `GITHUB_STEP_SUMMARY` on `start`, `complete` and `fail`, only for `github-actions[bot]`-authored comments. No workflow edits, no second renderer | task 13 shrinks to two script copies plus a parity test |
| Q2 | State for a stage not yet reached | Add `pending`. Done in the spec by the BA Agent (FR-483-002 and a new US-1 scenario) | task 7 |
| Q3 | `skipped` while `condition` is never evaluated | Derive from bypass transitions. Implementing `condition` is out of scope; tracked in issue #486 | task 7; task 12 fixes the `PIPELINES.md` sentence |
| Q4 | Produced artifact source | `pr` and `branch` only. Consequence: slice 1 cannot show the spec or ADR link the issue's acceptance criteria ask for; logged by the Architect as a new concern with a follow-up using the optional `payload` field | task 6 |
| Q5 | `timed-out` and `loop-budget-exceeded` | Show as `failed`, stored status as the reason | task 7 |

Other amendments applied: JSON escapes corrected to `\u003c`, `\u003e`, `\u0026` (the rendered glyphs had replaced them); last-occurrence tag parsing added to task 4; `latest` on `reconstructTimeline` accepted as additive; local-mode risk reduced.

## Later slices and carried architect concerns

The Architect's earlier concerns are recorded here so later plan updates start from them. Slice 1 writes none of this code, but three of them constrain slice 1 choices, noted in the last column.

| Concern | Slice | Proposed handling | Effect on slice 1 |
|---------|-------|-------------------|-------------------|
| `awaiting-approval` (stored) vs `waiting-for-human` (tracker) | 2 | Decided: gates reuse the stored `awaiting-approval`; the tracker maps it in the projection only; labels and dashboard unchanged | Projection maps it now (table above) |
| `position: after` semantics | 2 | A gate after step X runs after X's outcome resolves and before the transition is applied; it must fire even when the following step is bypassed. Stored as the reserved `gate` object. Not demonstrable end to end until `condition` exists | `gate` field reserved and tolerated by readers |
| Default gate timeout and the timer while paused | 2 and 4 | Decided: default stays 72h. While paused, gate expiry, step `timeout_minutes` and the wallclock budget are suspended; `/resume` extends each deadline by the paused duration, recorded as accumulated paused time in the audit | none |
| Audit spam from unauthorised commands | 2 | Decided: one audit entry per actor and command per run. The spec now says so (FR-483-014, NRT-483-005, NRT-483-007) | Dedup reads are already author-filtered, so a flood cannot suppress real events |
| Board discovery | 4 | Decided: an orchestrator-written label, output only (FR-483-024); the index workflow lists by label and reads comments only for those issues | none |
| Spec or ADR link not shown as an artifact | follow-up | New concern from Q4. Follow-up can use the optional `payload` field with no outcome change | none; slice 1 shows `pr` and `branch` |
| Slice 2 and 4 Security Agent review | 2, 4 | Required by ADR-483 before merge | none |

## Risks and mitigations

- **Fixture churn (finding 4).** Mitigated by task 1 going first and by the shared helper.
- **Wire-format change.** `serialiseJson` output differs byte-wise from `JSON.stringify` when text contains `<`, `>` or `&`, but stays valid JSON. Old engines read it. A test reads a payload written by the new serialiser with the old `parseStateBody` logic.
- **`reconstructTimeline` shape.** Step entries only gain fields and the top level gains `latest`; the Architect confirmed this is additive. One existing test (`toEqual` on the empty result) is updated deliberately.
- **Local mode.** No script or dashboard code writes `apm-pipeline-state`, so only someone running the engine by hand with a personal token is affected: their own run will not load its state until they list their login in `orchestrator_logins`. Keep the troubleshooting note and the log line naming the rejected login. Do not add implicit self-trust.
- **API volume.** One extra `listComments` per persisted transition is avoided by reusing the list; pagination cost is unchanged.
- **Mirror drift (ADR-006).** `engine/dist/index.js` rebuild and `verify-mirror` are in task 12.
- **Tooling.** `/speckit-plan`, `/speckit-tasks` and `/speckit-implement` are not present in this worktree (no `.claude/commands`). Per the role fallback, this plan was written manually from `.specify/templates/plan-template.md`; this will be noted in the PR description.

## Next steps

1. `tasks.md` written from the work breakdown above.
2. Implementation starts at task 1, with a `[WIP]` draft PR opened after the first commit.
3. The BA Agent's spec amendments (`pending` in FR-483-002, artifact source in FR-483-003, audit-spam limit in FR-483-014, pause timers, board label) are committed with this plan. Evaluating `condition` is issue #486 and does not block slice 1.
