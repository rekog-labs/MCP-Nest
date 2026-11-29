#!/usr/bin/env bash
#
# Runs the official MCP conformance suite's SEP-2640 (Skills) server scenarios
# against an mcp-nest server (tests/conformance/skills-server.ts).
#
#   scripts/skills-conformance.sh
#
# Every combination must pass: two catalogs (the TypeScript SDK's own
# conformance fixture, and one built from mcp-nest's folder / defineSkill() /
# SkillFiles sources), both protocol eras, and stateless + stateful HTTP for
# the 2025 era.
#
# Env: CONFORMANCE (default: the published package, pinned) — set it to run a
# local checkout instead, e.g. CONFORMANCE="npx tsx ../conformance/src/index.ts".
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${PORT:-3917}"
URL="http://localhost:${PORT}/mcp"
CONFORMANCE="${CONFORMANCE:-npx --yes @modelcontextprotocol/conformance@0.2.0-alpha.12}"
SCENARIOS="sep-2640-skills-enumeration sep-2640-skills-manifest sep-2640-skills-directory"
OUT="$(mktemp -d)"
FAILED=0

run() { # fixture stateful spec-version
  local fixture=$1 stateful=$2 version=$3
  if (: > "/dev/tcp/localhost/${PORT}") 2>/dev/null; then
    echo "port ${PORT} is already in use" >&2
    exit 1
  fi
  (cd "$ROOT" && FIXTURE=$fixture STATEFUL=$stateful PORT=$PORT exec bun run tests/conformance/skills-server.ts) &
  local pid=$!
  for _ in $(seq 1 60); do
    curl -s --max-time 2 -o /dev/null "$URL" && break
    kill -0 $pid 2>/dev/null || { echo "server exited" >&2; exit 1; }
    sleep 0.25
  done
  for scenario in $SCENARIOS; do
    local label="fixture=$fixture stateful=$stateful spec=$version $scenario"
    if $CONFORMANCE server --url "$URL" --scenario "$scenario" \
        --spec-version "$version" --force -o "$OUT" > "$OUT/last.log" 2>&1; then
      echo "PASS  $label  ($(grep -E '^Passed:' "$OUT/last.log"))"
    else
      FAILED=1
      echo "FAIL  $label"
      grep -E 'FAILURE|WARNING|SKIPPED|^Passed:|rror' "$OUT/last.log" || cat "$OUT/last.log"
    fi
    if grep -q 'SKIPPED' "$OUT/last.log"; then
      echo "      skipped checks:"; grep 'SKIPPED' "$OUT/last.log" | sed 's/^/      /'
    fi
  done
  kill $pid 2>/dev/null || true
  wait $pid 2>/dev/null || true
}

for fixture in sdk native; do
  run "$fixture" 0 2026-07-28
  run "$fixture" 0 2025-11-25
  run "$fixture" 1 2025-11-25
done

exit $FAILED
