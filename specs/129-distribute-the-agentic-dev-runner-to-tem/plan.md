## Implementation Plan — Issue #129

### Constitution Check

| Rule | How this plan satisfies it |
|------|---------------------------|
| No direct commits to main | Work will remain on feature branch `129-distribute-the-agentic-dev-runner-to-tem`; PR is required |
| Tests before implementation | Add external-install, re-initialization, mirror-parity, and divergence-marker tests before implementation edits |
| No hardcoded secrets | No credentials or secrets are introduced; smoke tests use synthetic values only |
| Input validation at boundaries | Existing `init.sh` mode/domain argument handling remains unchanged and is exercised by external-install tests |
| Data access scoping | The runner remains repository-scoped and reads project-local agent, workflow, and script files only |
| Coverage threshold | Existing test runner; add assertions that cover every new distribution and parity requirement |

### Approach

1. Add failing smoke assertions that initialization installs the Developer runner and support scripts in `--ai=copilot` and `--ai=both` consumer projects.
2. Extend re-initialization coverage to prove runner/support files are preserved and reported as skipped.
3. Add a credential-free smoke entry point that executes representative tool calls and outcome reporting without credentials or network access.
4. Compare the credential-free smoke result from an initialized consumer copy against the self-host runner copy.
5. Remove the accepted Developer-workflow divergence marker after making both workflow copies byte-identical.
6. Add a mirror check that compares the canonical `src/.github/scripts/` runner/support copies with the self-host `.github/scripts/` copies.
7. Document the installed Developer runner and migration behavior in README, INIT, and MIGRATION.

### Scope

- Implement distribution verification and drift checks only.
- Use existing canonical template and runner implementations.
- Do not change Developer Agent behavior or add another agent runner distribution mechanism.
