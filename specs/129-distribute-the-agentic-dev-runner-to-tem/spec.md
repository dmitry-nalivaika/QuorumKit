# Spec: Distribute the Agentic Developer Runner to Templates — Issue #129

## Overview
Projects initialized from QuorumKit must receive the same tool-using Developer Agent that the QuorumKit repository runs on itself, installed through the template/initializer path. Today consumers risk getting a weaker or non-functional developer step because the runner is not guaranteed to be present and verified in a fresh consumer project.

## User Stories

### US-1: Fresh consumer gets the tool-using Developer Agent
As a new QuorumKit consumer, I want initialization to install the developer runner and its support files, so that the Developer workflow works without manual copying or access to a QuorumKit checkout.

Acceptance Scenarios:
- Given an empty project When I run initialization Then the runner and its support files exist in the project's own workflow-scripts location.
- Given an initialized project When the Developer workflow runs Then it invokes only project-local installed files.
- Given an initialized project and no QuorumKit checkout available When the Developer workflow runs Then it completes without referencing any path outside the project.

### US-2: Re-initialization preserves my files
As an existing consumer, I want re-running initialization not to overwrite files I have customised, so that my changes are never lost.

Acceptance Scenarios:
- Given a project with a pre-existing runner or support file When I re-run initialization Then that file's content is unchanged and the skip is reported in the output.
- Given a project missing some files When I re-run initialization Then only the missing files are added.

### US-3: Maintainer trusts distributed parity
As a QuorumKit maintainer, I want evidence that distributed and self-host runners behave identically, so that the temporary divergence between the two workflow copies can be removed safely.

Acceptance Scenarios:
- Given the same task input When run through the self-host and distributed runner Then tool use and outcome reporting are equivalent.
- Given parity evidence is not yet available When changes are reviewed Then the divergence marker remains.

## Functional Requirements
- FR-001: Initialization MUST install the developer runner and every support file it requires into the consumer project's own scripts location.
- FR-002: Distributed Developer workflow templates MUST invoke only consumer-local installed files.
- FR-003: The distributed runner MUST provide the same tool-using behavior and outcome reporting as the self-host runner.
- FR-004: Initialization MUST NOT overwrite pre-existing consumer files and MUST report each skipped file.
- FR-005: Initialization MUST be safe to re-run, adding only missing files.
- FR-006: Documentation (README, INIT, MIGRATION) MUST describe how the runner is distributed, what is installed, and how existing consumers adopt it.
- FR-007: The temporary divergence marker between self-host and distributed Developer workflows MUST be removed only after parity is verified, and mirror verification MUST still pass.
- FR-008: Self-host and distributed behavior MUST remain in parity going forward, with a check that detects drift.

## Success Criteria
- [ ] A smoke test initializes a clean project and exercises the installed Developer workflow end to end without production credentials.
- [ ] The smoke test asserts that the runner and support files are present after initialization and that no path outside the project is used.
- [ ] A re-initialization test shows pre-existing files unchanged and skips reported.
- [ ] README, INIT and MIGRATION document the distribution.
- [ ] Parity evidence exists, and only then is the divergence marker removed.
- [ ] Mirror verification and the existing test suite pass.

## Key Entities
- Consumer project: a repository initialized from QuorumKit templates, owning its installed copies of scripts and workflows.
- Developer runner: the tool-using agent runner executed by the Developer workflow, plus its support files.
- Initialization: the process that installs templates into a consumer project, preserving existing files and reporting skips.

## Out of Scope
- Other agent runners.
- Changes to the Developer role, capabilities or behavior.
- Option (b): a reusable, versioned GitHub Action for the runner (future work; option (a) is the selected scope).
- Changes to any unrelated public Action interface.
- Implementation of the runner, docs and tests (covered by the plan/tasks phase).

## Security and Privacy Considerations
- No new credentials, secrets or permissions are introduced; the runner uses credentials and configuration already supplied by supported workflows.
- Workflow permissions remain least-privilege and unchanged.
- The smoke test must not use or require production credentials.
- Installing files never overwrites consumer content, avoiding silent tampering with consumer-owned code.
- A Security Agent review is required on the resulting PR (constitution). No PII is involved.

## Assumptions
- Option (a), distribution through the templates/initializer, is the selected approach.
- Credentials and configuration are already provided by supported workflows.
- The initializer already copies the shared scripts directory into consumers; remaining work is verification, documentation and divergence-marker removal.
- Pre-existing consumer files always take precedence over installed defaults.

## Open Questions
None.
