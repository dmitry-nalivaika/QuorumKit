# Spec: Pipeline Run View — Issue #483

**Issue:** #483
**Branch:** `483-pipeline-run-view-stage-by-stage-visibil`
**Type:** feature
**Status:** draft
**Architecture:** ADR-483 — Pipeline Run View: Tracker Projection, Configurable Gates and Run Controls

---

## Overview

This feature makes every pipeline run visible and controllable from GitHub. It adds a stage-by-stage tracker, configurable human-review gates, and slash-command run controls while preserving the audit channel as the authoritative source of truth. The tracker is a projection of existing audit state and must remain reproducible after a failed or repeated display update.

This spec is delivered incrementally: tracker and hardening first, gates second, PR and Job Summary mirrors after the tracker, and board/run controls last.

---

## User Stories

### US-1: Understand a Pipeline Run at a Glance

As a maintainer, I want to see all pipeline stages, their current state, duration, iteration, runtime, run link, and produced artifact in one issue comment, so that I can assess pipeline progress without reading raw audit logs.

**Acceptance Scenarios:**

- Given a run has a pipeline definition and audit history
  When its issue tracker is rendered
  Then it shows each pipeline stage once and identifies the stage state, duration, iteration count where applicable, runtime, workflow-run link, and produced artifact where applicable

- Given a stage is bypassed by a transition
  When the tracker is rendered
  Then it shows the stage as `skipped` and does not present it as `done`, `running`, or `waiting-for-human`

- Given a stage has not been reached and the run is still active
  When the tracker is rendered
  Then it shows the stage as `pending`

- Given a stage has reworked an earlier edge
  When the tracker is rendered
  Then it shows the rework path and the consumed loop-budget usage

- Given a live-status update fails
  When the tracker is reconstructed later
  Then all stage state and decisions are recoverable from the audit channel

### US-2: Pause for an Explicit Human Gate

As a maintainer, I want a pipeline step to declare who may review, where to review, a timeout, and a rejection route, so that sensitive stage transitions happen only after an authorised decision.

**Acceptance Scenarios:**

- Given a v2 pipeline step declares a gate
  When the run reaches the gate position
  Then the tracker shows `waiting-for-human`, names the allowed approvers or reviewer class, names the review links, records since when the gate is open, and shows the expiry

- Given the existing `approval: required` field is used
  When no new gate block is present
  Then the existing approval behavior remains unchanged, using the existing default timeout and approval semantics and an implicit `on_reject: end`

- Given an authorised user comments `/approve`
  When the gate is open
  Then the decision is recorded as approved with the user and timestamp, and the pipeline continues through its normal transition

- Given an authorised user comments `/reject <reason>` with a reason containing the text ` -->`
  When the gate is open
  Then the reason is recorded safely in the audit state and the pipeline uses `on_reject` or ends normally

- Given an authorised user comments `/skip`
  When `allow_skip` is true
  Then the gate is resolved as skipped and the pipeline continues

### US-3: Control a Pipeline Run from GitHub

As a maintainer, I want pause, resume, retry, and cancel controls to use slash commands, so that run controls are unambiguous and protected by repository permissions.

**Acceptance Scenarios:**

- Given a runnable pipeline is active
  When an authorised maintainer sends `/pause`
  Then the run becomes `paused`, no further agent dispatch occurs, and an open gate remains open

- Given a paused run
  When an authorised maintainer sends `/resume`
  Then the run continues from the same stage or gate and is no longer `paused`

- Given gate expiry, step timeout, or the wallclock budget is nearing expiry while a run is paused
  When an authorised maintainer sends `/resume`
  Then each deadline is extended by the paused duration, and the audit records the accumulated paused time

- Given a failed or stopped stage
  When an authorised maintainer sends `/retry`
  Then the current stage is retried once according to the existing retry and loop-budget rules

- Given an active or paused run
  When an authorised maintainer sends `/cancel`
  Then the run becomes terminal `cancelled`, an in-flight dispatched run is cancelled, and an open gate closes without any approval effect

- Given a duplicate or previously processed control command
  When it is received again
  Then it has no additional effect

### US-4: View the Same Tracker on GitHub Surfaces

As a maintainer or reviewer, I want the stage tracker mirrored where work is happening, so that issue, PR, and Actions views tell the same story.

**Acceptance Scenarios:**

- Given an issue run exists
  When audit state changes
  Then the single issue live-status comment is updated from the audit projection

- Given a PR is associated with the run
  When tracker state changes
  Then the PR comment carrying the run target contains the same stage states and decision status as the issue tracker

- Given an orchestrator or agent run executes
  When its Job Summary is generated
  Then the summary contains the same stage view and loop-budget display

- Given a display write fails
  When the audit is later reconstructed
  Then no tracker state is lost and the display update may be retried

### US-5: See All Active Runs in a Board Index

As a maintainer, I want a single generated index of active pipeline runs, so that I can find runs that are running, awaiting a human, failed, or complete.

**Acceptance Scenarios:**

- Given an issue carries the dedicated active-run label written by the orchestrator
  When the index workflow runs
  Then it recomputes one mutable tracking-comment index from the labelled issues

- Given a run changes state
  When the index recomputation runs or its schedule fires
  Then the row's stage and run status reflect the latest reconstructable audit state

- Given index updates overlap
  When both complete
  Then the recomputation remains safe and no per-issue writer creates index races

---

## Functional Requirements

- **FR-483-001:** The system MUST expose a pure stage tracker projection that derives markdown and stage state from the reconstructed audit timeline and pipeline definition, without reading or writing external systems.
- **FR-483-002:** The issue tracker MUST list every pipeline stage and display `pending` (not yet reached while the run is active), `done`, `running`, `waiting-for-human`, `skipped`, `failed`, `paused`, or `cancelled` for each stage. Stored status `awaiting-approval` MUST be shown as `waiting-for-human` in the display only; the stored status and labels MUST remain unchanged. Stored statuses `timed-out` and `loop-budget-exceeded` MUST be shown as `failed`, with the stored status named as the visible reason.
- **FR-483-003:** The tracker MUST display per-stage duration, iteration count, runtime, agent workflow-run link, and produced artifact where available; in this delivery, a produced artifact MUST be derived only from the agent result's `pr` and `branch` fields. Older v1 or pre-feature runs MUST render missing values consistently as `—`.
- **FR-483-004:** The tracker MUST display loop-budget consumption and rework paths, including consumed iterations and total step budget when loop-budget metadata is present.
- **FR-483-005:** The issue live-status comment MUST be updated in place with one run-specific comment. The audit channel MUST be written first, and display failures MUST NOT prevent or erase audit state.
- **FR-483-006:** The tracker projection MUST tolerate optional audit fields `agent_run_url`, `artifacts[]`, `started_at`, and `gate` without failing on older payloads.
- **FR-483-007:** The v2 pipeline schema MUST accept a declarative gate block on a step with these fields:
  - `position`: `before` or `after`; default `before`
  - `approvers`: optional list of user logins
  - `review`: optional list of review links
  - `timeout_hours`: optional positive timeout duration; default `72`
  - `on_reject`: optional object containing `to: <step>` or `end`
  - `allow_skip`: optional boolean; default `false`
- A gate with `position: after` MUST open only after the step's outcome is `success`.
- For explicit `gate:` blocks, validation MUST reject a gate when it has neither `on_reject` nor a transition that declares the `rejected` outcome.
- **FR-483-008:** The existing `approval: required` field plus `approval_timeout_hours` MUST remain valid in v1 and v2 as an equivalent default gate. The v2 equivalent MUST use `position: before`, no declared approvers, no review links, `timeout_hours` set from `approval_timeout_hours`, `allow_skip: false`, and an implicit `on_reject: end`. The explicit gate validation rule in FR-483-007 MUST NOT be applied to this legacy/default gate.
- **FR-483-009:** The v1 approval path MUST remain frozen; new gate blocks MUST be implemented only in the v2 path.
- **FR-483-010:** Pipeline validation and `regulation-lint` MUST reject any gate whose `on_reject.to` names a step that does not exist.
- **FR-483-011:** Pipeline validation and `regulation-lint` MUST recognise `rejected` as a declared synthetic orchestrator outcome before it can be used by gate transitions. Agents MUST NOT emit `rejected`.
- **FR-483-012:** Gate commands MUST use exactly `/approve`, `/reject <reason>`, and `/skip`. `/reject` MUST require a non-empty reason. `/skip` MUST be accepted only when the open gate declares `allow_skip: true`.
- **FR-483-013:** Gate commands and run-control commands MUST be processed only from users whose repository permission is `write`, `maintain`, or `admin`, intersected with any gate `approvers` list where declared.
- **FR-483-014:** An unauthorised gate or run-control command MUST be ignored and MUST not change run state or loop budget. The system MUST produce at most one audit entry per actor and command per run. Further attempts by the same actor and command in the same run MUST add no new audit comment and MAY be counted in the live-status projection; an audit comment MUST NOT be edited.
- **FR-483-015:** Gate decisions MUST be recorded with the step, position, request time, timeout time, decision, deciding user, decision time, and reason for reject decisions.
- **FR-483-016:** `/reject <reason>` MUST emit the synthetic outcome `rejected`; the run MUST transition through normal transitions or route to `on_reject.to`, or end when `on_reject` is `end`. Rejection routing MUST be counted against the loop budget.
- **FR-483-017:** Gate expiry MUST continue to emit the existing `timeout` outcome and transition according to the pipeline's normal timeout routing.
- **FR-483-018:** An open gate MUST be part of the `waiting-for-human` tracker state and MUST not itself dispatch or complete the following step. For `position: after`, the gate MUST open only after a successful outcome from the attached step.
- **FR-483-019:** `/pause` MUST change an active run to `paused`, prevent new agent dispatches, leave an open gate open, and suspend gate expiry, step timeout, and wallclock-budget deadlines.
- **FR-483-020:** `/resume` MUST be accepted only for a `paused` run and MUST resume the run at the same stage or open gate. On resume, gate expiry, step timeout, and wallclock-budget deadlines MUST be extended by the accumulated paused duration recorded in the audit.
- **FR-483-021:** `/retry` MUST be accepted only for a failed or stopped stage, MUST re-dispatch the current stage, and MUST apply existing retry and loop-budget constraints.
- **FR-483-022:** `/cancel` MUST change the run to terminal `cancelled`, cancel an in-flight dispatched run using the existing workflow cancellation mechanism, close any open gate, and prevent later normal or gate transitions.
- **FR-483-023:** Run-control commands MUST share the existing issue-comment deduplication mechanism, produce an audit trail, and have no effect when repeated or already consumed.
- **FR-483-024:** Labels MUST remain outputs derived from state and MUST NOT be accepted as run-control or gate inputs.
- **FR-483-025:** A PR mirror MUST upsert one run-specific PR comment with the same tracker projection used by the issue surface. No new check-run lifecycle is required.
- **FR-483-026:** Every orchestrator and agent run MUST write a Job Summary containing the same tracker projection and loop-budget display.
- **FR-483-027:** The board index MUST be recomputed by a dedicated workflow that discovers active runs through a dedicated label written by the orchestrator as output only. The workflow MUST upsert one mutable comment on one labelled tracking issue and MUST not scan open-issue comments to discover runs.
- **FR-483-028:** The board index recomputation MUST use a separate concurrency group and MUST allow only one index writer at a time without cancelling a running recomputation.
- **FR-483-029:** GitHub Projects v2 MUST remain outside the baseline feature and no PAT or App token MUST be required.
- **FR-483-030:** GitHub comment commands MUST remain the single gate mechanism; GitHub Environments MUST NOT be used as the gate backing.
- **FR-483-031:** All free-text values written into audit or status payloads MUST be neutralised so they cannot terminate the audit/status marker or introduce a state-tag prefix. In particular, a reason containing ` -->` MUST remain data and MUST NOT close or truncate the payload.
- **FR-483-032:** Audit-channel and live-status-channel reads MUST accept only comments authored by the trusted orchestrator login set: `github-actions[bot]` by default, extended by an optional `orchestrator_logins` list in `src/agent-identities.yml`. An absent or empty list MUST leave the default unchanged.
- **FR-483-033:** The issue tracker, PR mirror, and Job Summary MUST not lose state when a display write fails because the audit and reconstructed timeline remain authoritative.
- **FR-483-034:** The tracker render MUST support comments up to the GitHub comment limit of 65,536 characters. It MUST preserve the newest state and highest-priority evidence; older rework iterations MAY be collapsed into a summary line once the limit would be exceeded.
- **FR-483-035:** The board index schedule MUST not run more frequently than once every 15 minutes, unless a workflow run update requires recomputation earlier.

### Negative and Security Test Requirements

- **NRT-483-001 — Forged audit comment:** A comment containing a valid-looking state tag but written by a non-orchestrator user MUST be ignored by audit, live-status, and timeline reconstruction reads.
- **NRT-483-002 — Forged live-status comment:** A comment containing a valid-looking status tag but written by a non-orchestrator user MUST be ignored by status lookup and MUST NOT be treated as a tracker source.
- **NRT-483-003 — Reject reason containing marker text:** A `/reject <reason>` command whose reason contains ` -->` MUST be parsed, persisted, and reconstructed without closing or truncating the audit payload.
- **NRT-483-004 — State-tag prefix in free text:** A free-text field containing text that begins with or resembles the audit state-tag prefix MUST be neutralised before serialisation and MUST remain recoverable as display text.
- **NRT-483-005 — Unauthorized gate decision:** A write-like comment or slash command from a user outside repository permissions or a declared approvers list MUST not alter gate or run state and MUST produce at most one audit entry per actor and command per run.
- **NRT-483-006 — Duplicate command:** Re-processing an already consumed gate or control command MUST not alter state or increment loop budget.
- **NRT-483-007 — Repeated unauthorized commands:** Repeated unauthorised commands from the same actor and command in the same run MUST not create additional audit comments or grow the audit thread with duplicate entries.

---

## Success Criteria

- [ ] For a run of `feature-pipeline`, the issue shows one updated tracker listing all stages with state, duration, iteration, runtime, workflow-run link, artifact, and loop-budget usage.
- [ ] Existing v1 pipelines and v2 pipelines using only `approval: required` continue to run unchanged, including legacy gates with no explicit reject route, with the default gate implicitly rejecting by ending the run.
- [ ] Gates can be declared after `ba`, after `architect`, or before merge, and reject with reason routes deterministically or ends the run.
- [ ] `/approve`, `/reject <reason>`, `/skip`, `/pause`, `/resume`, `/retry`, and `/cancel` are accepted only under the required authorization and dedup rules.
- [ ] A forged audit or live-status comment and free text containing ` -->` fail their negative tests.
- [ ] The PR and Actions mirrors match the issue tracker when audit state is reconstructed.
- [ ] The board index lists active runs with stage and status and has no cross-run comment race.
- [ ] Tracker rendering is covered for every state (`pending`, `done`, `running`, `waiting-for-human`, `skipped`, `failed`, `paused`, `cancelled`), loops, bypass-derived skipped stages, gates, long comment limits, and old v1 payloads.
- [ ] `docs/PIPELINES.md` and the pipeline validator describe the new gate schema and command behavior.

---

## Key Entities

- **PipelineRun:** A pipeline execution identified by run ID, pipeline name, issue, status, current stage, iterations, and audit history.
- **PipelineStage:** A named step with agent, runtime, state, duration, iteration, workflow link, and produced artifact. The display uses `waiting-for-human` for stored `awaiting-approval` and `failed` for stored `timed-out` or `loop-budget-exceeded`, while retaining the stored status as the reason.
- **HumanGate:** A step-attached review boundary with position, approvers, review links, timeout, reject route, skip permission, and decision record.
- **GateDecision:** The resolved gate result, actor, timestamp, reason, and whether approval, rejection, skip, timeout, or authorization failure occurred.
- **RunControl:** A deduplicated pause, resume, retry, or cancel command from an authorised repository collaborator.
- **TrackerProjection:** Deterministic markdown and stage state derived from audit history and the pipeline definition.
- **BoardIndex:** A recomputed mutable summary row set for all open issues with live pipeline status.

---

## Out of Scope

- Replacing or redesigning the local/server dashboard's existing timeline; its read-only role remains unchanged.
- Using GitHub Environments as the gate backing mechanism.
- Team approver support by baseline implementation; team resolution may be an opt-in follow-up requiring security review.
- GitHub Projects v2 or other external board adapters in the baseline.
- A new runtime kind, external service, or runtime dependency.
- Cost and token reporting, covered separately.
- Changing agent behaviour or the `apm-msg` protocol outcomes beyond the existing gate rejection outcome.
- Interactive write controls inside the dashboard; GitHub comments remain the control mechanism.
- Implementing pipeline `condition:` evaluation. `skipped` stages are derived only from transitions that bypass a stage. This work is tracked separately in issue #486.
- Spec or ADR links as tracker artifacts in this delivery. The artifact fields derive only from `pr` and `branch`; spec/ADR links require a separate follow-up.

---

## Security and Privacy Considerations

- Gate decisions and run controls MUST use repository collaborator authorization intersected with declared approvers.
- Run data is open-source GitHub issue data; no PII beyond public GitHub usernames and public comment metadata is introduced.
- Audit and status markers MUST remain unforgeable by non-orchestrator comment authors.
- Free-text data MUST be neutralised before embedding into structured markers to prevent marker truncation or payload injection.
- No PAT or additional token scope is required for baseline read and comment operations; run cancellation uses existing workflow permissions.
- The dashboard remains read-only and MUST not gain write access to GitHub or external systems.

---

## Assumptions

- ADR-483 is the architectural authority for this feature and ADR-004 audit/live-status semantics remain the basis of replay.
- Issue #177 remains the compatibility baseline for dashboard event timeline behavior; the new tracker adds a GitHub-native stage projection rather than replacing the timeline model.
- v1 pipelines remain frozen and do not acquire configurable gate blocks or new run controls.
- v2 audit state is append-only and reconstructable, and display comments are derived views.
- The trusted author set for authoritative audit and live-status comments is `github-actions[bot]` by default. An optional `orchestrator_logins` list in `src/agent-identities.yml` MAY extend that set for local or self-hosted identities; a human login is not trusted unless explicitly listed.
- The comment limit, workflow-run links, artifacts, and loop-budget metadata are treated as optional display enrichment in older runs.
- `skipped` stages are derived from transitions that bypass a stage; this delivery does not implement evaluation of pipeline `condition:` fields. Separate issue #486 tracks that capability.

---

## Open Questions

- None. The ADR resolves the gate schema, command grammar, authorization model, tracker states, board strategy, run controls, and comment hardening.
