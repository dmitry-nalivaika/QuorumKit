# Implementation Plan: Dashboard Copilot Initial Prompt Delivery

**Branch**: `325-dashboard-copilot-initial-prompt` | **Date**: 2026-12-01 | **Spec**: [spec.md](spec.md)
**Input**: Feature specification from `specs/325-dashboard-copilot-initial-prompt/spec.md`

## Summary

Fix the existing dashboard-to-Copilot handoff so that an explicit Copilot agent
invocation reliably installs/activates the packaged bridge and submits the
invocation's role and task context to the intended Copilot Chat session exactly
once. Surface bridge installation and delivery failures through the dashboard
log and an actionable VS Code notification. The current server looks for an
`apm-copilot-bridge` directory, while the packaged extension is located at
`engine/dashboard/extensions/quorumkit-copilot-bridge`; the implementation
should use the actual packaged extension and preserve the existing invocation
flow. The bridge package version must advance with its source changes so the
server's installed-version check refreshes an older installed extension.

## Technical Context

**Language/Version**: JavaScript; Node.js >=18
**Primary Dependencies**: Node.js built-ins, existing `ws` dashboard dependency,
VS Code Extension API and the installed GitHub Copilot Chat extension; no new
dependencies
**Storage**: Invocation context in `.copilot-agent-context.md`; per-invocation
workspace and delivery markers under `.apm-workspaces/`; no database
**Testing**: Vitest 5 (`engine/orchestrator/vitest.config.js`, tests in
`engine/tests/`)
**Target Platform**: Local developer workstation running the QuorumKit dashboard,
Visual Studio Code >=1.90, and GitHub Copilot Chat
**Project Type**: Node.js dashboard server plus a CommonJS VS Code extension
**Performance Goals**: Submit once after Copilot Chat becomes ready; wait at
most 250 ms for a launcher process outcome and do not delay dashboard invocation
on chat startup. Chat readiness uses a 2-second warm-up delay, followed by an
Agent-mode poll capped at 5 seconds.
**Constraints**: Preserve explicit user invocation and current pipeline/issue
context; no duplicate prompt delivery per invocation; no silent failure; do not
change non-Copilot agents or add dashboard/API routing
**Scale/Scope**: One local Copilot Chat handoff per dashboard invocation; no new
persistent service or shared state

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after design and before code.*

**Pre-code status**: This document is planning only; no implementation work may
begin until the spec checklist gate has been confirmed. The issue, spec directory,
and branch consistently use `325`. The spec contains no unresolved
`[NEEDS CLARIFICATION]` markers.

| Principle / gate | Assessment |
|---|---|
| I. Agent-First Design | **Pass.** The trigger remains the developer's explicit dashboard invocation; the bridge has the bounded responsibility of delivering the generated prompt to Copilot Chat. No new agent or skill is introduced. |
| II. NNN Traceability | **Pass.** Issue #325, this spec directory, and branch are aligned. |
| III. Spec-Before-Code | **Pass for planning; implementation gated.** The feature spec exists. Confirm `/speckit-checklist` has no blocking items before code changes. |
| IV. Dual-AI Compatibility | **Pass.** The change is limited to the existing Copilot-specific path; Claude and other runtime behavior remains unchanged. |
| V. Reusability and Zero-Config Defaults | **Pass.** Use the bridge already packaged with the dashboard; no consumer configuration or new dependency is required. |
| VI. Observable, Auditable Automation | **Pass with required behavior.** Log installation/submission failures in the dashboard and provide actionable VS Code feedback; do not report an unsubmitted clipboard fallback as successful automatic delivery. |
| VII. Simplicity and YAGNI | **Pass.** Correct the existing handoff and add focused tests; do not introduce a new service, storage system, or invocation option. |
| VIII. Orchestrator as Single Control Plane | **Pass.** The existing dashboard invocation remains the trigger; the bridge only completes the local handoff and does not sequence or invoke other agents. |
| IX. Dashboard as Read-Only Observability Surface | **Pass within existing boundary.** This fixes the already-existing, explicitly developer-triggered local invocation and does not add GitHub writes or a new dashboard control path. ADR-176 records the accepted local invocation/write-path precedent. Preserve the dashboard read-only audit boundary. |
| Quality/security gates | Before merge, verify dashboard behavior remains within ADR-176 constraints and obtain Security Agent review of the agent-invocation path, as required by the constitution. |

No constitution exception or new ADR is planned.

## Technical Approach

1. **Keep the existing invocation contract.** Trace `POST /api/terminal` through
   `handleCopilotInvoke`: it creates the prompt/context file, installs the
   bridge, creates a unique workspace, and opens VS Code. Do not change agent
   selection, pipeline routing, or Claude behavior. The existing dashboard
   invocation paths now require a server-issued capability; no new endpoint is
   introduced.
2. **Use and verify the canonical packaged bridge.** Resolve the install source to
   `engine/dashboard/extensions/quorumkit-copilot-bridge` (or a single shared
   path derived from that package) rather than the stale `apm-copilot-bridge`
   name, and increment the bridge package version so the installed-version
   check triggers an upgrade. Treat `.installed-version` as a cache, not proof:
   only skip installation when VS Code's installed-extension list confirms the
   matching publisher, extension name, and version. Reinstall when it is absent
   or mismatched, then verify the installed version before reporting success.
   Installation or verification failure must not be followed by a success log
   implying automatic delivery; show an actionable dashboard error/log.
3. **Make prompt delivery invocation-scoped and observable.** Associate the
   context prompt and completion marker with the unique workspace/invocation.
   Guard against duplicate activation/submission for that invocation, while
   permitting a later invocation to submit its own prompt. Only mark automatic
   delivery complete after a submit command succeeds. If the bridge cannot
   submit, report failure with next steps rather than silently presenting
   clipboard-only/manual delivery as success.
4. **Test through existing seams.** Extend the injected VS Code API tests for
   submit, duplicate activation, and failed delivery. Add a focused dashboard
   wiring regression test for packaged bridge resolution, invocation-specific
   context/workspace paths, and actionable installation-failure logging. The
   tests do not launch VS Code or require a live Copilot account.
5. **Restrict prompt authority.** Accept WebSocket handshakes only from the
   dashboard's localhost origins, require the per-server capability for
   invocation/control messages and HTTP action endpoints, and derive the
   Copilot prompt's agent identity from the allowlisted `agentId`.

The action request bodies and response shapes remain unchanged; the dashboard
client obtains the capability through the accepted WebSocket greeting and sends
it with action requests. No new dependency or data model is required. There are
no unresolved technology choices requiring separate research.

## Impacted Files

| File | Planned impact |
|---|---|
| `engine/dashboard/server.js` | Pass the packaged bridge location and dashboard logging/environment helpers to the installer; retain existing prompt, workspace, and launch flow. |
| `engine/dashboard/bridge-install.js` | Package and install the bridge; trust the version marker only when VS Code confirms the matching extension is installed, and verify after installation. |
| `engine/dashboard/index.html` | Retain the server-issued capability from the WebSocket greeting and send it with agent action requests. |
| `engine/dashboard/extensions/quorumkit-copilot-bridge/extension.js` | Ensure one delivery per unique invocation, distinguish actual submission from clipboard fallback, and surface actionable failure. |
| `engine/dashboard/extensions/quorumkit-copilot-bridge/package.json` | Bump the bridge extension version so existing installs are refreshed with the delivery fix. |
| `engine/tests/bridge-submit-prompt.test.js` | Add regression coverage for exactly-once success and visible failure using the injected VS Code API. |
| `engine/tests/dashboard-invoke-copilot.test.js` | Assert packaged extension wiring, invocation-specific context/workspace files, canonical prompt identity, and capability forwarding. |
| `engine/tests/dashboard-bridge-install.test.js` | Reproduce a same-version stale marker, assert that the missing bridge is reinstalled, and reject success when installation cannot be verified. |
| `engine/tests/dashboard-invoke.test.js` | Verify capability enforcement and rejection of untrusted WebSocket origins. |

No agent definitions, runtime routing, dependencies, lockfiles, or generated
engine bundles are expected to change.

## Verification Strategy

- **Bridge unit tests:** Assert successful prompt submission, one submission per
  invocation, independent contexts for distinct invocations, and actionable
  errors when Copilot Chat cannot accept a prompt.
- **Dashboard regression test:** Assert the packaged bridge path, unique
  workspace/context naming, and actionable installation-failure logging
  without launching VS Code.
- **Stale-marker regression test:** Seed a same-version marker while the fake
  VS Code CLI reports the bridge absent; assert that installation is attempted
  and that success is withheld unless the installed version is subsequently
  confirmed.
- **Invocation access-control tests:** Verify untrusted WebSocket origins are
  rejected, the server-issued capability is required for action endpoints, and
  caller-supplied agent names do not affect the Copilot prompt identity.
- **Focused regression command:** `cd engine/orchestrator && npx vitest run
  --silent=true ../tests/dashboard-bridge-install.test.js
  ../tests/bridge-submit-prompt.test.js
  ../tests/dashboard-invoke-copilot.test.js`.
- **Regression suite:** Run `cd engine/orchestrator && npm test -- --silent=true`
  to ensure existing dashboard, invocation, and orchestrator tests continue to
  pass.
- **Manual smoke test (when VS Code/Copilot is available):** Invoke two
  Copilot-configured agents from the dashboard, confirm each prompt appears once
  in its intended workspace chat, then simulate an unavailable bridge/Chat
  command and confirm the developer receives actionable feedback. This was not
  run in this session because a live VS Code/Copilot host was unavailable.
- **Acceptance mapping:** FR-001/FR-002 are demonstrated by automatic delivery
  to the intended chat exactly once per invocation; FR-003 is demonstrated by
  the failure regression case and the corresponding log/notification.

## Project Structure

### Documentation (this feature)

```text
specs/325-dashboard-copilot-initial-prompt/
├── plan.md              # This plan
└── spec.md              # Feature requirements
```

### Source Code (repository root)

```text
engine/
├── dashboard/
│   ├── server.js
│   └── extensions/
│       └── quorumkit-copilot-bridge/
│           ├── extension.js
│           └── package.json
├── orchestrator/
│   └── vitest.config.js
└── tests/
    ├── bridge-submit-prompt.test.js
    └── dashboard-invoke-copilot.test.js  # proposed focused regression test
```

**Structure Decision**: Keep the fix in the existing dashboard server and
packaged Copilot bridge, with Vitest coverage in the existing `engine/tests/`
suite. No new production module or interface is needed.

## Complexity Tracking

No constitution violations or added architectural complexity are planned.
