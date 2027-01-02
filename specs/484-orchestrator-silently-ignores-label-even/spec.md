# Spec: Orchestrator silently ignores label events when an issue already has a finished or failed run (no way to retry) — Issue #484

**Type:** bug-fix (Template C)

## Overview
When a pipeline run has already reached a terminal state (completed, failed, or timed-out), re-applying a trigger label results in no new run, no audit comment, and no orchestrator log line. The expected behavior is that a matching trigger either starts a new run or clearly reports why it did not, enabling a supported retry path.

## Reproduction
1. Use `feature-pipeline` with trigger labels `triaged` + `type:feature`, and label an issue so the run starts.
2. Let a step end with an outcome the pipeline can't continue from (e.g., `spec_gap` on the `ba` step; any `failed`, `completed` or `timed-out` end state behaves the same).
3. Fix the cause, then remove and re-apply the trigger label (or any label that makes the event match).
Observed: the orchestrator job succeeds with no `[orchestrator]` log lines, posts no comment, and no agent workflow is dispatched.
Expected: a new run starts, or an audit comment explains that the issue already has a finished run and how to restart it.

## Functional Requirements
- FR-001: When a label event matches a pipeline and the latest run state is terminal (`completed`, `failed`, or `timed-out`), the orchestrator must not return silently; it must either start a new run with a new `runId` or post an audit comment explaining that the prior run is terminal and how a restart can be initiated.
- FR-002: When a matching label event is suppressed or short-circuited in the event path, the orchestrator must emit a log line indicating the reason for the return.

## Success Criteria
- [ ] A regression test exists that fails before the fix and passes after it.
- [ ] Re-applying a trigger label after a terminal run produces either a new run or an audit comment describing the terminal state and restart path, with a corresponding orchestrator log line.

## Out of Scope
- Adding a new explicit restart command (e.g., `/retry` or `/restart`) beyond whatever restart path is documented by the fix.
- Changes to reconciler behavior when a pipeline step definition is missing.
- Changes to step `condition` evaluation or pipeline file ordering/precedence.

## Security and Privacy Considerations
N/A — no sensitive data or authentication changes are required to address this bug.

## Open Questions
None.
