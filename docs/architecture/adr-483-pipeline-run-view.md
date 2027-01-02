# ADR-483: Pipeline Run View — Tracker Projection, Configurable Gates and Run Controls

**Date**: 2027-01-02
**Status**: Accepted (2027-01-02, after spec review; see *Addendum*)
**Deciders**: Architect Agent, @dmitry-nalivaika

**Issue**: #483 — Pipeline Run View: stage-by-stage visibility and human-review gates on GitHub
**Extends**: ADR-004 (live-status + audit channels), ADR-007 (substrate contract), ADR-177 (timeline derivation)
**Spec**: `specs/483-pipeline-run-view-stage-by-stage-visibil/spec.md`. This ADR fixes the architectural shape; the BA Agent owns requirements.

## Context

A run of `feature-pipeline` is visible on GitHub only as a five-bullet live-status comment (`persistV2`, `engine/orchestrator/index.js`) and hidden `apm-pipeline-state` audit comments. Issue #483 asks for per-stage visibility, a PR and Actions mirror, configurable human gates with approve/reject/skip, a cross-feature board, and run controls (pause, resume, retry, cancel).

Findings from the current code that shape the decision:

- The audit channel already supports full reconstruction (`timeline-reconstructor.js`, ADR-004 invariant). A tracker can be a pure projection; no new source of truth is needed.
- `approval: required` is already honoured on **any** step (`index.js` v1 path ~L172, v2 path ~L365). Only `release` uses it today. What is missing is approvers, review links, reject, skip and a `timeout` outcome, not the gate mechanism itself.
- The orchestrator is a sequence of short event-driven jobs serialised per issue by `concurrency: apm-orchestrator-<issue>` with `cancel-in-progress: false` (ADR-007 §2–3).
- `orchestrator.yml` already holds `issues: write`, `pull-requests: write` and `actions: write`. No additional token scope is needed for the baseline design.
- **Security gap that this feature would widen.** `state-manager.js` serialises state as `<!-- apm-pipeline-state: ${JSON.stringify(state)} -->` and parses up to the first ` -->`. Audit reads filter on `body.includes(STATE_TAG)` (L51, L90, L110) with no author check. Any commenter can therefore forge or truncate audit state. Today that is a latent risk. Gate decisions and a user-supplied `/reject <reason>` make it directly exploitable against a human-review control.

A new decision is required because this introduces new payload fields and command grammar on an existing wire contract, defines a new workflow, and rejects a natively attractive option (GitHub Environments) that the issue asks to investigate.

## Decision

1. **One renderer, three sinks, all projections.** The stage tracker is a pure function `renderTracker(timeline, pipelineDef) → markdown`, built on `timeline-reconstructor.js`, with no I/O. Its output is written to (a) the issue live-status comment (tag `apm-pipeline-status`, unchanged — this extends ADR-004, it does not supersede it), (b) a PR comment carrying `<!-- apm-pipeline-status: {"runId":…,"target":"pr"} -->`, and (c) `$GITHUB_STEP_SUMMARY`. Sinks are best-effort and written after the audit comment. A failed write never loses state.
2. **Additive audit payload fields.** Optional `agent_run_url`, `artifacts[]` (`{kind, ref}`), `started_at`, and a `gate` object (`{step, position, requestedAt, timeoutAt, decision, decidedBy, decidedAt, reason}`). Readers tolerate absence, so v1 runs and pre-#483 v2 runs render with "—".
3. **Gates are a declarative `gate:` block on a step**, with `position: before|after` (default `before`, matching current semantics), `approvers`, `review` links, `timeout_hours`, `on_reject` (`{to: <step>}` or `end`) and `allow_skip`. `approval: required` plus `approval_timeout_hours` stays valid as sugar for a default gate, so existing pipelines are unchanged. Gates are implemented in the v2 path only; the v1 path is frozen.
4. **Gate commands** `/approve`, `/reject <reason>`, `/skip` extend `approval-gate.js` and ride the existing `issue_comment` dedup key (ADR-007 §1). Authorisation is collaborator permission (`write|maintain|admin`), intersected with `approvers` when declared. Reject emits a synthetic orchestrator outcome `rejected`, resolved through normal transitions or `on_reject`, and counted by `loop-budget`. Gate expiry emits the existing `timeout` outcome. `rejected` is declared in the regulation document but agents never emit it.
5. **GitHub Environments are not the gate backing.** Comment commands are the single mechanism.
6. **Run controls are slash commands only** (`/pause`, `/resume`, `/retry`, `/cancel`), handled by the orchestrator through the same authorisation and dedup path as gates. Labels are output, never input. New statuses: `paused`, `cancelled` (terminal). Cancel and retry cancel the in-flight dispatched run using the existing `actions: write`.
7. **Board view is a generated index, not a Project.** A new workflow `pipeline-index.yml` (`workflow_run` of the orchestrator plus a schedule) **recomputes the whole index** from open issues with a live-status comment and writes one mutable comment on a single labelled tracking issue. It has its own concurrency group `apm-pipeline-index` with `cancel-in-progress: false`. GitHub Projects v2 is an opt-in adapter, outside the baseline.
8. **Prerequisite hardening, delivered with slice 1 (before any gate ships).** (a) Every free-text value written into an audit or status payload is neutralised so it cannot contain ` -->` or a state-tag prefix (for example escape `<`, `>` as `<`, `>` in the serialised JSON). (b) All audit and live-status reads filter to comments authored by the orchestrator identity, as ADR-004 already assumes.

## Rationale

- **Projection over new state** satisfies Constitution §VIII (stateless, state in GitHub) and §VI (audit trail), and makes the issue's AC "fully re-derivable from the audit channel" true by construction. One renderer prevents the three surfaces from drifting.
- **PR comment, not a check run**, reuses the ADR-004 upsert/locate algorithm and existing `pull-requests: write`. A check run would add a second lifecycle (attach to head SHA, re-create on every push) for no extra information. Constitution §VII prefers existing GitHub primitives.
- **Step-level `gate` with `position: after`** expresses "review after `ba`" correctly even when the next step (`architect`) is conditionally skipped. A gate attached to the *next* step would silently not fire. Keeping `approval: required` as sugar honours Constitution §V (no breaking change to installed pipelines).
- **Environments rejected** because: (i) they are bound to a *job*; a job waiting on an environment holds the per-issue concurrency group, so the queued `/approve` event for the same issue waits behind it and cannot run — a deadlock by construction (ADR-007 §2); (ii) no reject reason, no reject routing; (iii) required reviewers on private repos depend on plan tier, violating zero-config (§V); (iv) it would split the audit trail across two systems (§VI).
- **Slash commands over labels for control**: label events are authorised at triage level and the orchestrator itself writes `status:*` labels, so a label input would loop and bypass the write-permission check.
- **Index as a full recompute in its own concurrency group**: per-issue serialisation (ADR-007 §2) does not protect a shared resource. Having every orchestrator run PATCH one index comment would re-introduce exactly the race ADR-007 closed. A read-all/write-one job is idempotent and safe to lose or repeat.
- **Projects v2 not baseline**: writing user/org Projects needs a PAT or GitHub App token; the default `GITHUB_TOKEN` cannot. That violates least-privilege and zero-config defaults (Constitution Security section, §V).
- **Hardening first** because the feature's core promise is a trustworthy human gate; a gate whose state any commenter can forge is not a gate.

## Consequences

**Positive**: one consistent stage view on issue, PR and Actions; gates usable after `ba`, `architect` or before merge with reject-with-reason; no new runtime dependency (Constitution §VII); no new token scope; existing pipelines unchanged; audit-channel forgery closed for all current and future commands.

**Negative**: audit payload grows (more fields per transition); two more live-status comments per run (PR, index row source); a new workflow to maintain; v1 runs do not get gates or the new tracker.

**Risks**:
- *Comment size*: a long loop-heavy run could exceed the 65 536-character comment limit. Mitigate: renderer truncates older rework iterations into a summary line and the test suite covers a max-budget run.
- *API volume*: index recompute reads one comment list per active run. Mitigate: bounded by active runs; cache-free; schedule interval ≥ 15 min.
- *Team approvers* need org-team read, which `GITHUB_TOKEN` lacks. Mitigate: baseline is user logins plus repo permission; teams are opt-in and need Security Agent review (ARCH-CONCERN below).
- *Mirror drift*: `src/` is source of truth (ADR-006); `engine/dist/index.js` must be rebuilt and `verify-mirror` must pass.

## Required spec content (for the BA Agent)

1. Gate schema fields and defaults, including the `approval: required` equivalence and validator/`regulation-lint` rules (`on_reject.to` must name an existing step; `rejected` declared).
2. The exact command grammar and who may issue each command; behaviour for unauthorised users (ignored, noted in audit).
3. Pause/resume/retry/cancel state machine, including what happens to an in-flight agent run and to an open gate.
4. Tracker state vocabulary (`done`, `running`, `waiting-for-human`, `skipped`, `failed`, plus `paused`, `cancelled`) and the loop-budget display.
5. The prerequisite hardening (Decision 8) as an explicit functional requirement with negative tests (forged comment, payload containing ` -->`).
6. Comment-size limit behaviour.

## Alternatives Considered

| Option | Pro | Con | Rejected Because |
|--------|-----|-----|-----------------|
| Enrich the existing live-status comment only | Cheapest; good slice 1 | No PR/Actions/board surface; no gate UI | Adopted as slice 1 of this design, insufficient alone |
| GitHub Environments for gates | Native "Review deployments" button | Job-bound; deadlocks with per-issue concurrency; no reject reason; plan-dependent | See Rationale |
| Check run for the PR mirror | Appears in the Checks tab | Second lifecycle per head SHA; no extra information | PR comment reuses ADR-004 mechanics |
| Labels as control input | Easy for users | Triage-level authorisation; orchestrator also writes labels (feedback loop) | Bypasses the write-permission check |
| Gate attached to the next step only | Simpler schema | Does not fire when the next step is conditionally skipped | Incorrect for "review after `ba`" |
| Each run PATCHes a shared index comment | No extra workflow | Cross-issue PATCH race that ADR-007 §2 does not cover | Re-creates the race |
| GitHub Projects v2 as the board | Native board and fields | Needs PAT/App token; per-repo setup | Violates least-privilege and zero-config; kept as opt-in adapter |
| External dashboard only | Already exists | Not on GitHub; constitution §IX makes it read-only | Does not meet the goal |

## Delivery slices and ADR coverage

| Slice | Scope | Decisions |
|-------|-------|-----------|
| 1 | Tracker renderer, issue live-status, Job Summary, payload hardening | 1, 2, 8 |
| 2 | Gates, approve/reject/skip, `timeout` outcome | 3, 4, 5 |
| 3 | PR mirror | 1 |
| 4 | Board index, run controls | 6, 7 |

Slices 3 and 4 need no further ADR. Slice 2 needs a Security Agent review (new command surface and authorisation logic). Slice 4 controls touch workflow `actions: write` usage and need the same review (Constitution §Security).

## Addendum (2027-01-02) — Orchestrator identity for author filtering

Spec FR-483-032 and its Assumptions presume a "configured orchestrator identity". None exists: `identity-registry.js` maps logins to **agent** slugs only, and ADR-004 assumed an orchestrator author without defining one. Local pipeline runs also author comments under the operator's own login, so a `github-actions[bot]`-only filter would make existing local runs lose their state.

**Decision 8(b) is refined as follows.**
- The trusted author set for audit and live-status reads is `{github-actions[bot]}` by default (zero-config, Constitution §V).
- An optional `orchestrator_logins` list in `src/agent-identities.yml` extends the set for local mode and self-hosted identities. It is validated by `agent-identities.schema.json`. An empty or absent list leaves the default unchanged.
- Rollout order: land the filter and the schema change together, with a test that a pre-existing `github-actions[bot]` audit thread still loads.
- A human login is never trusted implicitly. A local operator must list their own login.

**Spec follow-up (BA Agent):** replace the Assumptions line on "a configured orchestrator identity" with this definition, and make FR-483-026 (Job Summary) a MUST, since the issue's acceptance criteria require it. Neither changes the architecture.

## Addendum 2 (2027-01-02) — Decisions from the slice 1 plan review

1. **`condition:` is not evaluated by the engine today** (verified: no engine code reads it). `skipped` is therefore derived from bypass transitions only. Implementing `condition` is a separate feature and out of scope for #483. The `position: after` rationale in Decision 3 stands (a gate must not depend on whether the following step runs), but it is no longer demonstrable end to end until `condition` exists.
2. **Agent-run Job Summary (FR-483-026) is written by `agent-report.cjs`**, not by editing agent workflows and not by a second renderer. On `start`, `complete` and `fail`, when `GITHUB_STEP_SUMMARY` is set, the reporter reads the run's live-status comment (tag `apm-pipeline-status`, authored by `github-actions[bot]`) and appends its body. One renderer is preserved because the comment *is* the renderer's output. The summary shows the tracker as of the last orchestrator update. Failure is non-fatal. The bot-login constant is duplicated from `trusted-authors.js`; a test pins parity.
3. **Gates reuse the stored status `awaiting-approval`.** The tracker maps it to `waiting-for-human` in the projection only; labels and dashboard behaviour are unchanged.
4. **Pause semantics (slice 4):** while a run is `paused`, gate expiry, step `timeout_minutes` and the wallclock budget are suspended. `/resume` extends each deadline by the paused duration, recorded in the audit as accumulated paused time.
5. **Board discovery (slice 4):** a dedicated label written by the orchestrator as output only (FR-483-024), so the index workflow lists by label and reads comments only for those issues.
