#!/usr/bin/env bash
# Measure what each diddaemon process costs with no traffic at all.
#
# Usage: ops/perf/idle.sh <state-dir> [tenants] [seconds]     default 1 tenant, 120 s
#
#   PERF_PG_ADMIN_URL   admin URL (default postgres://localhost:5432/postgres)
#   PERF_PORT           app port (default 8700); the role ports and the HTTPS source take the next four
#   PERF_SETTLE         seconds between readiness and the first reading (default 60)
#
# Starts a fresh instance of this checkout with ops/run-local.sh, whose HTTPS source lets the
# tenants' observers pull as in a deployment, adds tenants until there are `tenants` of them, waits
# until the registry role serves them all, and prints per process the CPU time it used in the
# window as a percentage of one core. CPU time, not a load figure, so other work on the machine
# changes the result little. The instance is stopped at the end.
set -euo pipefail
cd "$(dirname "$0")/../.."

state="${1:?Usage: $0 <state-dir> [tenants] [seconds]}"
tenants="${2:-1}"
seconds="${3:-120}"
port="${PERF_PORT:-8700}"
database=diddaemon_idle_test
admin="${PERF_PG_ADMIN_URL:-postgres://localhost:5432/postgres}"
mkdir -p "$state"

export DIDDAEMON_PG_ADMIN_URL="$admin" DIDDAEMON_DATABASE="$database"
export DIDDAEMON_STATE_DIR="$state/instance" DIDDAEMON_PORT="$port"
export DIDDAEMON_AGENT_PORT=$((port + 1)) DIDDAEMON_CUSTODY_PORT=$((port + 2))
export DIDDAEMON_REGISTRY_PORT=$((port + 3)) DIDDAEMON_REGISTRY_SOURCE_PORT=$((port + 4))
export DIDDAEMON_INSTALL=0

# 1. A fresh instance, stopped when this script ends.
ops/run-local.sh --reset > "$state/run.log" 2>&1 &
instance=$!
trap 'kill "$instance" 2> /dev/null || true; wait "$instance" 2> /dev/null || true' EXIT
until grep -q " ready at " "$state/run.log"; do
  kill -0 "$instance" 2> /dev/null || { cat "$state/run.log" >&2; exit 1; }
  sleep 1
done

# 2. The tenants, and the registry role serving each of them.
psql "${admin%/*}/$database" -qc "INSERT INTO tenants(name, title)
  SELECT 'idle-' || n, 'Idle ' || n FROM generate_series(2, $tenants) n"
served() {
  curl -fsS "http://127.0.0.1:$DIDDAEMON_REGISTRY_PORT/health" |
    node -p 'Object.keys(JSON.parse(require("fs").readFileSync(0)).tenants).length'
}
for ((attempt = 0; attempt < 120; attempt++)); do
  [[ "$(served)" == "$tenants" ]] && break
  sleep 1
done
[[ "$(served)" == "$tenants" ]] || { echo "Only $(served) tenants opened" >&2; exit 1; }
sleep "${PERF_SETTLE:-60}"

# 3. CPU time of the app and its children, at both ends of the window.
app="$(lsof -t -nP -iTCP:"$port" -sTCP:LISTEN)"
pids="$app $(pgrep -P "$app" | xargs)"
cpu() { ps -o time= -p "$1" | awk -F'[:-]' '{ for (i = 1; i <= NF; i++) s = s * (i == NF - 2 && NF == 4 ? 24 : 60) + $i; print s }'; }
name() {
  local command
  command="$(ps -o command= -p "$1")"
  case "$command" in
    *"process.ts "*) sed -E 's/.*process\.ts ([a-z]+).*/\1/' <<< "$command" ;;
    *worker.ts*)     echo worker ;;
    *)               echo gateway ;;
  esac
}
declare -a before=()
started="$(date +%s)"
for pid in $pids; do before+=("$(cpu "$pid")"); done
sleep "$seconds"
elapsed=$(($(date +%s) - started))
echo "keri-ts $(node -p 'require("./node_modules/keri-ts/package.json").version'), $tenants tenant(s), $elapsed s idle"
index=0
for pid in $pids; do
  awk -v name="$(name "$pid")" -v a="${before[index]}" -v b="$(cpu "$pid")" -v t="$elapsed" \
    'BEGIN { printf "%-9s %5.1f%% of a core\n", name, 100 * (b - a) / t }'
  index=$((index + 1))
done
