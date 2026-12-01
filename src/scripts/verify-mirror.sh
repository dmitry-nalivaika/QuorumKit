#!/usr/bin/env bash
# =============================================================================
# verify-mirror.sh — ADR-006 §4 source-of-truth + mirror integrity check
#
# `src/` is the canonical home for agent definitions, runtime registry, and
# pipeline files (FR-002, FR-007, FR-014). The Copilot-tree under
# `src/.github/instructions/` (and any installed `.github/instructions/`)
# is a generated mirror produced by `src/scripts/init.sh`. This script blocks PRs
# whose changes leave the mirror stale.
#
# Checks:
#   M1. Every `src/agents/<slug>-agent.md` (or `<slug>.md`) has a matching
#       `src/.github/instructions/<short>.instructions.md` entry.
#   M2. The `src/runtimes.yml` and `src/agent-identities.yml` SoT files exist
#       and parse as YAML (no Copilot-tree mirror is required for these — they
#       are read by the orchestrator directly).
#   M3. `docs/AGENT_PROTOCOL.md` exists (regulation document — single SoT,
#       not mirrored, per ADR-006 §5).
#
# Exit code: 0 on success, 1 on any failure.
# =============================================================================
set -euo pipefail

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; BOLD='\033[1m'; NC='\033[0m'
ok()   { echo -e "${GREEN}✓${NC}  $*"; }
warn() { echo -e "${YELLOW}⚠${NC}  $*"; }
fail() { echo -e "${RED}✗${NC}  $*"; FAILED=$((FAILED + 1)); }
h1()   { echo -e "\n${BOLD}── $* ──${NC}"; }

FAILED=0
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

# Map a `src/agents/<filename>` to its mirror short name.
# The convention used by init.sh:
#   ba-product-agent.md     → ba-agent.instructions.md
#   developer-agent.md      → dev-agent.instructions.md
#   qa-test-agent.md        → qa-agent.instructions.md
#   <other>-agent.md        → <other>-agent.instructions.md
mirror_short() {
  case "$1" in
    ba-product-agent.md)  echo "ba-agent" ;;
    developer-agent.md)   echo "dev-agent" ;;
    qa-test-agent.md)     echo "qa-agent" ;;
    *)
      # strip .md
      local base="${1%.md}"
      echo "$base"
      ;;
  esac
}

# ─── M1: agent definition mirror parity ──────────────────────────────────────
h1 "M1. Agent definitions mirrored to Copilot tree"

if [ ! -d "src/agents" ]; then
  warn "src/agents/ not found — skipping M1"
else
  for f in src/agents/*.md; do
    [ -f "$f" ] || continue
    base=$(basename "$f")
    short=$(mirror_short "$base")
    target="src/.github/instructions/${short}.instructions.md"
    if [ -f "$target" ]; then
      ok "$base ↔ $target"
    else
      fail "$base has no Copilot-tree mirror at $target — run src/scripts/init.sh to regenerate"
    fi
  done
fi

# ─── M2: source-of-truth registry files exist + parse ────────────────────────
h1 "M2. Source-of-truth registry files (src/runtimes.yml, src/agent-identities.yml)"

for sot in src/runtimes.yml src/agent-identities.yml; do
  if [ ! -f "$sot" ]; then
    fail "Missing $sot (FR-007 / FR-013 — required SoT)"
    continue
  fi
  parsed=0
  if command -v python3 >/dev/null 2>&1 && python3 -c "import yaml" 2>/dev/null; then
    if python3 -c "import sys, yaml; yaml.safe_load(open('$sot'))" 2>/dev/null; then
      ok "$sot parses (python3 + PyYAML)"
      parsed=1
    else
      fail "$sot is not valid YAML (python3 + PyYAML)"
      parsed=1
    fi
  fi
  if [ "$parsed" -eq 0 ] && [ -d engine/orchestrator/node_modules/js-yaml ]; then
    if (cd engine/orchestrator && node -e "require('js-yaml').load(require('fs').readFileSync('../../$sot','utf8'))") 2>/dev/null; then
      ok "$sot parses (node + js-yaml)"
      parsed=1
    else
      fail "$sot is not valid YAML (node + js-yaml)"
      parsed=1
    fi
  fi
  if [ "$parsed" -eq 0 ]; then
    warn "no YAML parser available — skipped parse check for $sot"
  fi
done

# ─── M3: regulation document is present ──────────────────────────────────────
h1 "M3. Regulation document (docs/AGENT_PROTOCOL.md)"

if [ -f "docs/AGENT_PROTOCOL.md" ]; then
  ok "docs/AGENT_PROTOCOL.md present"
else
  fail "Missing docs/AGENT_PROTOCOL.md (FR-014, ADR-006 §5 — single regulation SoT)"
fi

# ─── M4: anti-mirror — templates/src/pipelines/ MUST NOT exist ──────────────
h1 "M4. Pipelines are not mirrored (src/.github/pipelines/ must NOT exist)"

if [ -e "src/.github/pipelines" ]; then
  fail "M4: 'src/.github/pipelines/' MUST NOT exist (ADR-006 §3, FR-005 — pipelines are not mirrored). Remediation: rm -rf src/.github/pipelines && update src/scripts/init.sh to copy from src/pipelines/."
else
  ok "M4: src/.github/pipelines/ absent"
fi

# ─── M5: workflow byte-parity (overlap only) ─────────────────────────────────
h1 "M5. Workflow byte-parity for files present in BOTH .github/workflows/ and src/.github/workflows/"

if [ -d ".github/workflows" ] && [ -d "src/.github/workflows" ]; then
  for wf in .github/workflows/*.yml; do
    [ -f "$wf" ] || continue
    name="$(basename "$wf")"
    template="src/.github/workflows/$name"
    if [ -f "$template" ]; then
      if cmp -s "$wf" "$template"; then
        ok "M5: $name byte-identical"
      else
        if grep -qE '#[[:space:]]*apm-allow-divergence:' "$wf" "$template"; then
          ok "M5: $name divergence acknowledged via 'apm-allow-divergence:' marker"
        else
          fail "M5: '$wf' diverges from '$template' (FR-016). Remediation: make the two files byte-identical, OR add '# apm-allow-divergence: <reason>' to one copy if the split is intentional (e.g. FR-011 self-host vs distributed). Diff:"
          diff -u "$template" "$wf" | sed 's/^/    /' | head -40 || true
        fi
      fi
    fi
  done
else
  warn "M5: skipped (one or both workflow trees missing)"
fi

# ─── M6: .github/agents/ must be byte-identical to src/agents/ when present ──
h1 "M6. .github/agents/ byte-parity with src/agents/ (if present)"

if [ -d ".github/agents" ]; then
  m6_fail=0
  for f in src/agents/*.md; do
    [ -f "$f" ] || continue
    base=$(basename "$f")
    target=".github/agents/$base"
    if [ ! -f "$target" ]; then
      fail "M6: 'src/agents/$base' has no counterpart at '$target'. Run dev-setup.sh or init.sh to sync."
      m6_fail=1
    elif ! diff -q "$f" "$target" > /dev/null 2>&1; then
      fail "M6: '$target' differs from 'src/agents/$base'. Run dev-setup.sh to resync."
      m6_fail=1
    fi
  done
  [ "$m6_fail" -eq 0 ] && ok "M6: .github/agents/ present and byte-identical to src/agents/"
else
  ok "M6: .github/agents/ absent (will be created by dev-setup.sh / init.sh)"
fi

# ─── M7: self-host Principle IV parity (.github/agents ↔ .claude/agents and .github/instructions) ──
h1 "M7. Self-host Principle IV parity (src/agents \u2194 .claude/agents AND .github/instructions)"

if [ -d "src/agents" ] && [ -d ".claude/agents" ] && [ -d ".github/instructions" ]; then
  for f in src/agents/*.md; do
    [ -f "$f" ] || continue
    base=$(basename "$f")
    short=$(mirror_short "$base")
    claude_target=".claude/agents/$base"
    instr_target=".github/instructions/${short}.instructions.md"
    if [ ! -f "$claude_target" ]; then
      fail "M7: '$base' has no Claude counterpart at '$claude_target' (FR-018, Principle IV). Remediation: cp '$f' '$claude_target'."
    elif [ ! -f "$instr_target" ]; then
      fail "M7: '$base' has no Copilot instruction counterpart at '$instr_target' (FR-018, Principle IV). Remediation: create '$instr_target' pointing at 'src/agents/$base'."
    else
      ok "M7: $base ↔ Claude + Copilot self-host counterparts present"
    fi
  done
else
  warn "M7: skipped (src/agents, .claude/agents, or .github/instructions missing)"
fi

# ─── M8: engine must be invoked via uses:, not run: node scripts/orchestrator/ ──
h1 "M8. Distributed workflows MUST invoke engine via 'uses:' (no 'node scripts/orchestrator/' or 'node engine/orchestrator/' references)"

m8_paths=( ".github/workflows" "src/.github/workflows" )
m8_violations=0
for p in "${m8_paths[@]}"; do
  [ -d "$p" ] || continue
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    # `# apm-allow:` exempts a documented transition reference (e.g. before the
    # engine Action is published). The reason MUST appear inline.
    if echo "$line" | grep -qE '#[[:space:]]*apm-allow:'; then
      continue
    fi
    fail "M8: $line — engine must be invoked via 'uses:' Action ref (FR-019). Remediation: replace with 'uses: dmitry-nalivaika/quorumkit/engine@<sha>'."
    m8_violations=$((m8_violations + 1))
  done < <(grep -RnE --exclude-dir=node_modules "run: *node (scripts|engine)/orchestrator/" "$p" 2>/dev/null || true)
done
if [ "$m8_violations" -eq 0 ]; then
  ok "M8: no 'node (scripts|engine)/orchestrator/' references in distributed workflows"
fi

# ─── M9: third-party Actions MUST be SHA-pinned (40 hex chars) ───────────────
h1 "M9. Third-party Actions MUST be pinned by full 40-character commit SHA"

m9_paths=( ".github/workflows" "src/.github/workflows" "engine" )
m9_violations=0
for p in "${m9_paths[@]}"; do
  [ -d "$p" ] || continue
  # Find every 'uses:' line that is NOT a local action (./...) and NOT pinned by 40-hex.
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    # An explicit `# apm-allow:` comment exempts a placeholder line (e.g. an
    # Action that has not yet published a tagged release). The reason MUST be
    # documented inline; reviewers track these.
    if echo "$line" | grep -qE '#[[:space:]]*apm-allow:'; then
      continue
    fi
    # Extract the value after 'uses:' for filtering.
    # `grep -Rn` output is `path:line:content`; strip the leading two ':'-separated fields,
    # then drop the leading '- uses:' / 'uses:' prefix and any trailing comment.
    target=$(echo "$line" | sed -E 's/^[^:]+:[0-9]+://; s/^[[:space:]]*-?[[:space:]]*uses:[[:space:]]*//; s/[[:space:]]*#.*$//; s/[[:space:]]*$//' )
    # Skip empty / local actions / docker images.
    case "$target" in
      ''|./*|docker://*) continue ;;
    esac
    # Pass if pinned by full 40-hex SHA (with optional comment already stripped).
    if echo "$target" | grep -qE '^[A-Za-z0-9._/-]+@[0-9a-f]{40}$'; then
      continue
    fi
    fail "M9: $line — third-party Action MUST be pinned by full 40-character commit SHA (FR-031). Remediation: replace with 'uses: <owner>/<repo>@<40-hex-sha>  # <tag>'."
    m9_violations=$((m9_violations + 1))
  done < <(grep -RnE --exclude-dir=node_modules "^[[:space:]]*-?[[:space:]]*uses:[[:space:]]*[^./]" "$p" 2>/dev/null || true)
done
if [ "$m9_violations" -eq 0 ]; then
  ok "M9: every third-party 'uses:' is SHA-pinned (40 hex chars)"
fi

# M10: Developer runner support files remain byte-identical with the canonical template.
h1 "M10. Developer runner support-file parity"

m10_fail=0
if [ -d ".github/scripts" ] && [ -d "src/.github/scripts" ]; then
  for f in src/.github/scripts/*.cjs; do
    [ -f "$f" ] || continue
    base="$(basename "$f")"
    target=".github/scripts/$base"
    if [ ! -f "$target" ]; then
      fail "M10: '$f' has no self-host counterpart at '$target'"
      m10_fail=1
    elif ! cmp -s "$f" "$target"; then
      fail "M10: '$target' differs from canonical '$f'; run init.sh or dev-setup.sh to resync"
      m10_fail=1
    fi
  done
  [ "$m10_fail" -eq 0 ] && ok "M10: Developer runner support files are byte-identical"
else
  warn "M10: skipped (self-host or template .github/scripts/ directory missing)"
fi

# ─── Verdict ─────────────────────────────────────────────────────────────────
echo ""
if [ "$FAILED" -eq 0 ]; then
  echo -e "${GREEN}${BOLD}✓ verify-mirror passed (ADR-006 invariants hold)${NC}"
  exit 0
else
  echo -e "${RED}${BOLD}✗ verify-mirror failed: $FAILED issue(s) — fix before merging${NC}"
  exit 1
fi
