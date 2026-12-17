#!/usr/bin/env bash
# Start a diddaemon instance for a load run (ops/perf/README.md) and stay in the foreground.
#
# Usage: ops/perf/run-server.sh <state-dir> [--reset]
#
#   PERF_PORT            app port (default 8700); the agent and custody roles take +1 and +2
#   PERF_DATABASE        database name, must end in _test (default diddaemon_perf_test)
#   PERF_PG_ADMIN_URL    admin URL (default postgres://localhost:5432/postgres)
#   PERF_SAMPLE_MS       perf line interval in every process (default 5000)
#   PERF_CUSTODY_FLAGS   extra Deno flags for the custody role, e.g. --inspect=127.0.0.1:9230
#   PERF_AGENT_FLAGS     the same for the agent role
#
# Email capture mode (links at /__test/emails), tenant `default` with signup grants for one
# service-led issuer and one service-led verifier (every other email signs up as an edge-led
# holder), the role ports on loopback, everything else diddaemon's defaults. The log goes to
# <state-dir>/server.log.
set -euo pipefail
cd "$(dirname "$0")/../.."

state="${1:?Usage: $0 <state-dir> [--reset]}"
reset="${2:-}"
port="${PERF_PORT:-8700}"
database="${PERF_DATABASE:-diddaemon_perf_test}"
admin="${PERF_PG_ADMIN_URL:-postgres://localhost:5432/postgres}"

[[ "$database" == *_test ]] || { echo "PERF_DATABASE must end in _test" >&2; exit 1; }
for p in "$port" $((port + 1)) $((port + 2)); do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN > /dev/null 2>&1; then
    echo "Port $p is in use" >&2
    exit 1
  fi
done

if [[ "$reset" == --reset ]]; then
  psql "$admin" -qc "DROP DATABASE IF EXISTS \"$database\" WITH (FORCE)"
  rm -rf "$state"
fi
exists="$(psql "$admin" -Atc "SELECT 1 FROM pg_database WHERE datname = '$database'")"
[[ "$exists" == 1 ]] || psql "$admin" -qc "CREATE DATABASE \"$database\""
mkdir -p "$state"
chmod 700 "$state"
initialize=0
[[ -f "$state/runtime.json" ]] || initialize=1

export DATABASE_URL="${admin%/*}/$database"
export DIDDAEMON_DATA_DIR="$state/data"
export DIDDAEMON_SECRET_FILE="$state/runtime.json"
export DIDDAEMON_INITIALIZE_SECRETS="$initialize"
export PUBLIC_ORIGIN="http://127.0.0.1:$port" HOST=127.0.0.1 PORT="$port"
export DIDDAEMON_AGENT_PORT=$((port + 1)) DIDDAEMON_CUSTODY_PORT=$((port + 2))
export DIDDAEMON_ENV=test DIDDAEMON_TEST_EMAIL_CAPTURE=1
export DIDDAEMON_SIGNUP_GRANTS="issuer@example.test=service:issue:Perf Issuer;verifier@example.test=service:verify:Perf Verifier"
export DIDDAEMON_PERF_SAMPLE_MS="${PERF_SAMPLE_MS:-5000}"
export DIDDAEMON_PERF_CUSTODY_DENO_FLAGS="${PERF_CUSTODY_FLAGS:-}"
export DIDDAEMON_PERF_AGENT_DENO_FLAGS="${PERF_AGENT_FLAGS:-}"
exec deno run -A src/runtime/main.ts >> "$state/server.log" 2>&1
