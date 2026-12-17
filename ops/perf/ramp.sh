#!/usr/bin/env bash
# One load run: a fresh diddaemon (ops/perf/run-server.sh --reset), the sampler, then the driver.
#
# Usage: ops/perf/ramp.sh <run-dir> [load.ts options...]
#
# Everything lands in <run-dir>: server.log (with the `perf` lines), samples.jsonl, results.jsonl,
# load.out. The custody and agent roles listen for an inspector on 9230 and 9231 for
# ops/perf/profile.ts. The server and the sampler are stopped when the driver ends.
set -euo pipefail
cd "$(dirname "$0")/../.."
run="${1:?Usage: $0 <run-dir> [load.ts options...]}"
shift
mkdir -p "$run"
export PERF_PG_ADMIN_URL="${PERF_PG_ADMIN_URL:-postgres://localhost:5432/postgres}"
export PERF_CUSTODY_FLAGS="${PERF_CUSTODY_FLAGS---inspect=127.0.0.1:9230}"
export PERF_AGENT_FLAGS="${PERF_AGENT_FLAGS---inspect=127.0.0.1:9231}"
port="${PERF_PORT:-8700}"
# The PostgreSQL port, for the sampler to count connections to it.
pgport="${PERF_PG_ADMIN_URL%/*}"
pgport="${pgport##*:}"
[[ "$pgport" =~ ^[0-9]+$ ]] || pgport=5432

ops/perf/run-server.sh "$run/state" --reset &
server=$!
sampler=""
stop() {
  [[ -n "$sampler" ]] && kill "$sampler" 2> /dev/null || true
  kill "$server" 2> /dev/null || true
  wait "$server" 2> /dev/null || true
  mv "$run/state/server.log" "$run/server.log" 2> /dev/null || true
}
trap stop EXIT INT TERM
for ((i = 0; i < 120; i++)); do
  curl -fsS "http://127.0.0.1:$port/readyz" > /dev/null 2>&1 && break
  kill -0 "$server" 2> /dev/null || { tail -30 "$run/state/server.log" >&2; exit 1; }
  sleep 1
done
DATABASE_URL="${PERF_PG_ADMIN_URL%/*}/${PERF_DATABASE:-diddaemon_perf_test}" \
  deno run -A ops/perf/pin-schema.ts > "$run/pin-schema.out" 2>&1
deno run -A ops/perf/sample.ts --port "$port" --pg-port "$pgport" --every 5000 --out "$run/samples.jsonl" > "$run/sample.out" 2>&1 &
sampler=$!
DIDDAEMON_PERF_SAMPLE_MS=5000 deno run -A --unstable-ffi ops/perf/load.ts \
  --origin "http://127.0.0.1:$port" --out "$run/results.jsonl" "$@" > "$run/load.out" 2>&1
