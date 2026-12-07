#!/usr/bin/env bash
#
# Runs the official MCP conformance suite's SEP-2663 (Tasks) server scenarios
# against an mcp-nest server (tests/conformance/tasks-server.ts).
#
#   scripts/tasks-conformance.sh
#
# Two runs, and both must pass:
#   - one process with the memory task store;
#   - two processes that share one SQLite task store, behind a round-robin
#     proxy, so the requests of one task land on different replicas.
#
# Tasks exist only on protocol revision 2026-07-28. The scenario
# tasks-status-notifications is skipped by the suite itself (pending a rewrite
# against subscriptions/listen); mcp-nest sends no status notifications.
#
# Env: CONFORMANCE (default: the published package, pinned) — set it to run a
# local checkout instead, e.g. CONFORMANCE="npx tsx ../conformance/src/index.ts".
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${PORT:-3917}"
URL="http://localhost:${PORT}/mcp"
CONFORMANCE="${CONFORMANCE:-npx --yes @modelcontextprotocol/conformance@0.2.0-alpha.12}"
SCENARIOS="tasks-lifecycle tasks-capability-negotiation tasks-wire-fields
  tasks-request-state-removal tasks-mrtr-input tasks-request-headers
  tasks-dispatch-and-envelope tasks-status-notifications
  tasks-required-task-error tasks-mrtr-composition"
OUT="$(mktemp -d)"
FAILED=0
PIDS=()

stop() {
  for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${PIDS[@]}"; do wait "$pid" 2>/dev/null || true; done
  PIDS=()
}
trap stop EXIT

free() { # port
  if (: > "/dev/tcp/localhost/$1") 2>/dev/null; then
    echo "port $1 is already in use" >&2
    exit 1
  fi
}

ready() { # url pid
  for _ in $(seq 1 60); do
    curl -s --max-time 2 -o /dev/null "$1" && return 0
    kill -0 "$2" 2>/dev/null || { echo "server exited" >&2; exit 1; }
    sleep 0.25
  done
  echo "server did not start" >&2
  exit 1
}

server() { # port [task db]
  free "$1"
  (cd "$ROOT" && PORT=$1 TASK_DB=${2:-} exec bun run tests/conformance/tasks-server.ts) &
  PIDS+=($!)
  ready "http://localhost:$1/mcp" $!
}

scenarios() { # label
  for scenario in $SCENARIOS; do
    local label="$1 $scenario"
    if $CONFORMANCE server --url "$URL" --scenario "$scenario" \
        --spec-version 2026-07-28 --force -o "$OUT" > "$OUT/last.log" 2>&1; then
      echo "PASS  $label  ($(grep -E '^Passed:' "$OUT/last.log"))"
    else
      FAILED=1
      echo "FAIL  $label"
      grep -E 'FAILURE|WARNING|^Passed:|rror' "$OUT/last.log" || cat "$OUT/last.log"
    fi
    if grep -q 'SKIPPED' "$OUT/last.log"; then
      echo "      skipped checks:"; grep 'SKIPPED' "$OUT/last.log" | sed 's/^/      /'
    fi
  done
}

# One process, memory store.
server "$PORT"
scenarios "store=memory"
stop

# Two replicas, one SQLite store, a round-robin proxy in front.
DB="$OUT/tasks.sqlite"
server $((PORT + 1)) "$DB"
server $((PORT + 2)) "$DB"
free "$PORT"
(cd "$ROOT" && PORT=$PORT UPSTREAMS="http://localhost:$((PORT + 1)),http://localhost:$((PORT + 2))" \
  exec bun run tests/conformance/round-robin-proxy.ts) &
PIDS+=($!)
ready "$URL" $!
scenarios "store=sqlite replicas=2"
stop

exit $FAILED
