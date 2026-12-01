# Migration Guide — APM / Agentic Dev Stack → QuorumKit (v3)

This guide documents every breaking change introduced in Issue #67 and tells you
exactly what to update in your consumer project.

> **Wire-format tokens and `.apm/` directory were NOT renamed in the v3 rebranding release (#67).**
> `apm-msg`, `apm-state`, `apm-pipeline-state`, and `.apm/` paths were unchanged in v3.
> The `.apm/` directory is retired in Issue #251 — see the [migration section below](#upgrading-from-apm-layout-to-src-layout-issue-251).
> Existing GitHub Issues with embedded `<!-- apm-state -->` blocks continue to work.

---

## Quick checklist

- [ ] Rename `apm.yml` → `quorumkit.yml` in your project root
- [ ] Update the `name` field inside `quorumkit.yml` from `agentic-dev-stack` to `quorumkit`
- [ ] Update `uses:` paths in your GitHub Actions workflows
- [ ] Update `npm install` / `package.json` dependency name
- [ ] Update VS Code extension command references (if you scripted them)

---

## Before / after reference table

### 1. Consumer configuration manifest

| Before | After |
|--------|-------|
| `apm.yml` (file name) | `quorumkit.yml` |
| `name: agentic-dev-stack` (field inside `apm.yml`) | `name: quorumkit` |

**Action required:**
```bash
mv apm.yml quorumkit.yml
# Then edit quorumkit.yml:
sed -i '' 's/^name: agentic-dev-stack/name: quorumkit/' quorumkit.yml
```

> `scripts/init.sh` will exit non-zero with a migration notice if it detects
> `apm.yml` without a corresponding `quorumkit.yml`.

---

### 2. GitHub Actions `uses:` paths

| Before | After |
|--------|-------|
| `uses: dmitry-nalivaika/agentic-dev-stack/engine@v2` | `uses: dmitry-nalivaika/quorumkit/engine@v3` |
| `uses: dmitry-nalivaika/agentic-dev-stack/engine@<sha>` | `uses: dmitry-nalivaika/quorumkit/engine@<sha>` |

**Action required:** Update every `.github/workflows/*.yml` that references the engine:
```bash
grep -rl "dmitry-nalivaika/agentic-dev-stack" .github/workflows/ | \
  xargs sed -i '' 's|dmitry-nalivaika/agentic-dev-stack|dmitry-nalivaika/quorumkit|g'
```

Then re-run the installer to get updated workflow templates:
```bash
bash /path/to/quorumkit/scripts/init.sh --upgrade --apply --engine-ref=v3
```

---

### 3. NPM package names

| Before | After |
|--------|-------|
| `npm install apm-engine` | `npm install quorumkit-engine` |
| `"apm-engine": "^2.x"` in `package.json` | `"quorumkit-engine": "^3.x"` |
| `import ... from 'apm-orchestrator'` | `import ... from 'quorumkit-orchestrator'` |

**Action required:**
```bash
npm uninstall apm-engine apm-orchestrator
npm install quorumkit-engine quorumkit-orchestrator
```

---

### 4. VS Code extension

| Before | After |
|--------|-------|
| Extension name: `APM Copilot Bridge` | `QuorumKit Copilot Bridge` |
| Extension ID: `apm-copilot-bridge` | `quorumkit-copilot-bridge` |
| Command: `apm.submitAgentPrompt` | `quorumkit.submitAgentPrompt` |
| Publisher: `apm` | `quorumkit` |
| VSIX file: `apm-copilot-bridge-*.vsix` | `quorumkit-copilot-bridge-*.vsix` |

**Action required:** Uninstall the old extension and install the new VSIX.
If you reference `apm.submitAgentPrompt` in any VS Code tasks or scripts,
update them to `quorumkit.submitAgentPrompt`.

---

### 5. Repository URL / GitHub reference

| Before | After |
|--------|-------|
| `github.com/dmitry-nalivaika/agentic-dev-stack` | `github.com/dmitry-nalivaika/quorumkit` |
| `git clone https://github.com/dmitry-nalivaika/agentic-dev-stack` | `git clone https://github.com/dmitry-nalivaika/quorumkit` |

---

## What did NOT change

The following identifiers are **intentionally frozen** in v3 and will be renamed
in a future release with a dedicated protocol-migration ADR:

| Identifier | Reason frozen |
|-----------|--------------|
| `apm-msg` (HTML comment token) | Changing breaks existing GitHub Issue state recovery |
| `apm-state` (HTML comment token) | Same — embedded in live Issue bodies |
| `apm-pipeline-state` (HTML comment token) | Same |
| `<!-- apm-state -->` blocks | Same |

---

## Running the installer after migration

```bash
# On an existing project:
mv apm.yml quorumkit.yml
sed -i '' 's/^name: agentic-dev-stack/name: quorumkit/' quorumkit.yml

# Re-run init to pull updated templates:
bash /path/to/quorumkit/scripts/init.sh --ai=both

# Or for v2 → v3 workflow upgrade:
bash /path/to/quorumkit/scripts/init.sh --upgrade --apply --engine-ref=v3
```

---

## Dashboard Webhook Secrets and Headers (v2 → v3)

The dashboard webhook authentication identifiers have been renamed:

| v2 (old)                  | v3 (new)                          |
|---------------------------|-----------------------------------|
| `APM_WEBHOOK_SECRET`      | `QUORUMKIT_WEBHOOK_SECRET`        |
| `X-APM-Webhook-Secret`    | `X-QuorumKit-Webhook-Secret`      |
| `APM_PORT`                | `QUORUMKIT_PORT`                  |
| `APM_PROJECT_DIR`         | `QUORUMKIT_PROJECT_DIR`           |
| `APM_PACKAGE_DIR`         | `QUORUMKIT_PACKAGE_DIR`           |

**Action required:**

1. Rename the GitHub Actions secret in your repo from `APM_WEBHOOK_SECRET` to `QUORUMKIT_WEBHOOK_SECRET`.
2. If you have the `uses: ./.github/workflows/orchestrator.yml` template installed, re-run `init.sh` (or manually edit the workflow) to use `QUORUMKIT_WEBHOOK_SECRET` and `X-QuorumKit-Webhook-Secret`.
3. Update any scripts or reverse-proxies that send `X-APM-Webhook-Secret` to send `X-QuorumKit-Webhook-Secret` instead.

---

## Developer runner distribution — Issue #129

The Developer workflow is now distributed with the same tool-using runner used
by QuorumKit's self-host workflows:

- Re-run `bash /path/to/quorumkit/scripts/init.sh --ai=copilot` or
  `--ai=both` to install `.github/scripts/dev-agent-runner.cjs`,
  `.github/scripts/agent-report.cjs`, and the remaining project-local runner
  support scripts.
- Existing files are preserved; re-running initialization reports and skips
  any hand-edited runner or support file.
- Distributed workflows invoke only `.github/scripts/` files inside the
  consumer repository and do not require a QuorumKit source checkout.
- The self-host and distributed Developer workflows now use the same runner
  and mirror check M10 detects future support-script drift.

No migration is required for projects that do not use the Copilot Developer
workflow. Existing projects adopt the runner by re-running the initializer.

---

## [3.2.0] — Issue #283 (additive only, no migration required)

Issue #283 packaged the dashboard server/UI and the local-pipeline scripts
(`pipeline.sh`, `branch-guard.sh`) inside the `quorumkit-engine` npm package
and made `init.sh` copy the pipeline scripts into every consumer project
automatically. This is a **MINOR, additive-only release**:

- No files were renamed or removed from the consumer-facing layout.
- `scripts/pipeline.sh` and `scripts/branch-guard.sh` continue to work
  unchanged — they now point at a new internal canonical location
  (`src/scripts/`) via a backward-compatible shim, transparent to consumers.
- No action is required to upgrade. Running `npx quorumkit-engine dashboard`
  from your project root (instead of a QuorumKit source-clone path) is now
  the recommended way to launch the dashboard — see
  [`docs/DASHBOARD.md`](DASHBOARD.md).

Any *future* breaking file-layout change will continue to use the
`init.sh --upgrade --apply` mechanism documented above, with its own
dedicated section in this guide.

---

## Bug-fix pipeline now starts with a BA step — Issue #377 (MINOR, manual edit if you customised the file)

`bug-fix-pipeline.yml` was `dev → qa → reviewer`. The Developer Agent refuses to start
without `specs/NNN-*/spec.md` (Constitution §III, Spec-Before-Code), so every `type:bug`
issue stopped at `dev`. The shipped pipeline is now `ba → dev → qa → reviewer`: the BA
Agent writes a short bug-fix spec (Template C) first, and a missing or inadequate spec
(`spec_gap`) is routed back to `ba` instead of looping on `dev`. See
[ADR-377](architecture/adr-377-bug-fix-pipeline-spec-gate.md).

This is a **MINOR** change: no files were renamed or removed.

**`init.sh` does not overwrite an existing pipeline file.** It only copies a template
when `src/pipelines/<name>.yml` is absent, and prints "already exists — skipping" otherwise.
If your project already has `src/pipelines/bug-fix-pipeline.yml`, re-running the installer
leaves it untouched and you must apply the change by hand. This is the exact difference:

```diff
-# Chain: dev → qa → reviewer
+# Chain: ba → dev → qa → reviewer
@@
-entry: dev
+entry: ba
@@
 steps:
+  - name: ba
+    agent: ba-agent
+    timeout_minutes: 60
+
   - name: dev
@@
 transitions:
   # ── happy path forward ──
+  - { from: ba,       outcome: success,     to: dev }
   - { from: dev,      outcome: success,     to: qa }
   - { from: qa,       outcome: success,     to: reviewer }
+
+  # ── BA reworks its own spec / waits for a person ──
+  - { from: ba,       outcome: spec_gap,    to: ba }
+  - { from: ba,       outcome: needs-human, to: ba }
@@
   - { from: reviewer, outcome: blocker,     to: dev }
+  - { from: reviewer, outcome: spec_gap,    to: ba }
@@
-  - { from: dev,      outcome: spec_gap,    to: dev }
+  - { from: dev,      outcome: spec_gap,    to: ba }
```

Also refresh the agent definitions: the Developer Agent now reports a missing spec as
`spec_gap` (not `blocker`), and the BA Agent gains Template C for `type:bug` issues.
Without the updated Developer Agent, a missing spec is reported as `blocker`, which is
not routed to `ba`.

**The automated agents changed too, and the installer skips these files when they already
exist** ("already exists — skipping"). The pipeline routes above only work if the workflow
and script that run the two agents can do what the routes assume, so delete the old copy
and re-run `init.sh`, or copy the files from the QuorumKit release:

| File | What changed |
|------|--------------|
| `.github/scripts/dev-agent-runner.cjs` | `signal_outcome` accepts `spec_gap`; the prompt says to report a missing spec that way; a hand-posted `agent-report.cjs` report is refused so a run reports exactly one result |
| `.github/workflows/copilot-agent-ba.yml` | for a `type:bug` issue with no spec, asks the model for the spec and writes `specs/NNN-slug/spec.md` before the publish step (token budget 4096) |
| `.github/scripts/ba-spec-author.cjs` | new; the logic the BA workflow uses (a new file, so the installer does add it) |

Without the updated runner the Developer Agent still cannot report `spec_gap` in CI; without
the updated BA workflow the `ba` step reports `spec_gap` for a bug with no spec and repeats
until the loop budget is spent.

Apply the change when no bug-fix run is in flight. Runs already stuck on the old
definition (for example #376 and #377) should be re-triggered after the change merges.

---

## Further help

- Open an Issue at `github.com/dmitry-nalivaika/quorumkit/issues`
- See `CHANGELOG.md` for the full release notes
- See `docs/architecture/adr-067-quorumkit-rebranding.md` for the full rationale

---

## Upgrading from `.apm/` layout to `src/` layout (Issue #251)

This section covers consumer projects initialised before Issue #251. If you ran
`init.sh` after the v3.1 release you already have the `src/` layout and can skip
this section.

### What changed

| Before (`.apm/` layout) | After (`src/` layout) |
|-------------------------|----------------------|
| `.apm/pipelines/*.yml` | `src/pipelines/*.yml` |
| `.apm/runtimes.yml` | `src/runtimes.yml` |
| `.apm/agent-identities.yml` | `src/agent-identities.yml` |
| `.apm/agents/*.md` | `.github/agents/*.md` |
| `.apm/skills/*/` | `.github/skills/*/` |

### Migration steps

```bash
# 1. Move pipeline configs
mkdir -p src/pipelines
mv .apm/pipelines/*.yml src/pipelines/

# 2. Move runtime and identity configs
mv .apm/runtimes.yml src/runtimes.yml
mv .apm/agent-identities.yml src/agent-identities.yml

# 3. Move agent and skill definitions
mkdir -p .github/agents .github/skills
mv .apm/agents/*.md .github/agents/
cp -r .apm/skills/* .github/skills/

# 4. Remove the now-empty .apm/ directory
rm -rf .apm/

# 5. Re-run init to refresh workflow templates
bash /path/to/quorumkit/scripts/init.sh --ai=both
```

> **Note:** If your project already has a `src/` directory for application
> source code, the QuorumKit files are placed alongside it in `src/pipelines/`,
> `src/runtimes.yml`, and `src/agent-identities.yml`. This is intentional — `src/`
> is the QuorumKit canonical root for all consumer-installed config files after
> Issue #251.
