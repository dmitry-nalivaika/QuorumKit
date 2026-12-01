# Spec: Fix Dashboard Copilot Initial Prompt Injection — Issue #325

**Issue:** #325
**Branch:** `325-dashboard-copilot-initial-prompt`
**Type:** bug-fix (Template C)

## Overview

When a developer invokes a Copilot-configured agent from the dashboard, the
workspace opens but Copilot Chat remains empty. The developer must manually
provide the agent's initial instructions and task context before it can start.

## Reproduction

1. In the QuorumKit dashboard, select a pipeline or issue and invoke an agent
   configured for Copilot.
2. The dashboard opens the selected pipeline's workspace in Visual Studio Code.
3. Observe that Copilot Chat is empty and the agent's role and task instructions
   have not been submitted.

Observed: Copilot Chat waits for the developer to manually enter the initial
instructions.

Expected: The invoked agent's initial instructions and task context are submitted
to Copilot Chat automatically.

## Functional Requirements

- **FR-001:** When a developer invokes a Copilot-configured agent from the
  dashboard, the corresponding agent role and task context MUST be delivered to
  Copilot Chat automatically.
- **FR-002:** The initial instructions MUST be submitted to the Copilot Chat
  session for the selected pipeline or issue, once per invocation, without
  requiring the developer to copy or type them manually.
- **FR-003:** If the initial instructions cannot be submitted, the developer
  MUST receive an actionable error or log indicating that delivery failed.

## Success Criteria

- [ ] A regression test fails when the initial Copilot prompt is not delivered
      and passes when it is delivered automatically.
- [ ] Invoking a Copilot-configured agent delivers the corresponding initial
      instructions and task context without manual input.
- [ ] Each invocation submits the initial prompt only once to the intended
      Copilot Chat session.
- [ ] Prompt-delivery failures are surfaced rather than leaving an unexplained
      empty chat.

## Out of Scope

- Changing invocation behavior for AI tools other than Copilot.
- Changing an agent's role, task, or pipeline routing.
- Changes to the agent's work after its initial instructions have been
  delivered.
- Broader dashboard orchestration changes.

## Security and Privacy Considerations

N/A — this fix delivers existing agent context within the current single-user
dashboard and introduces no new personal data or access-control behavior.

## Open Questions

None — the issue provides the reproduction, observed behavior, expected
behavior, and required delivery-failure handling.
