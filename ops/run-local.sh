#!/usr/bin/env bash
# Run diddaemon from this checkout on one machine, in email capture mode: the
# local recipe of docs/integration.md section 9, with the HTTPS registry
# source that lets tenant observers pull (and so verify across tenants). The
# source keeps its port and its CA across restarts: a registry keeps the URL it
# was made with, so credentials issued before a restart still verify after it.
#
# Usage: ops/run-local.sh [--reset]
#   --reset  drop the database and the state directory first
#
# Needs Deno, Node 24 with npm, and PostgreSQL reachable as
# $DIDDAEMON_PG_ADMIN_URL. Every setting has a default below; override it in
# the environment. A second instance needs other ports, database and state.
#
# Steps: install the checkout's locked npm packages and build its web pages
# (every start, so they match the commit), start the HTTPS listener of
# ops/local-registry-source.ts at $DIDDAEMON_REGISTRY_SOURCE_PORT in front of
# the registry port, with the CA it made once in the state directory, start
# `deno task start`, wait for GET /readyz, then stay in the foreground until
# interrupted. Captured email:
#   curl "$PUBLIC_ORIGIN/__test/emails?email=<address>@example.test"
set -euo pipefail
cd "$(dirname "$0")/.."

reset=false
case "${1:-}" in
  "")      ;;
  --reset) reset=true ;;
  *)       echo "Usage: $0 [--reset]" >&2; exit 2 ;;
esac

: "${DIDDAEMON_PG_ADMIN_URL:=postgres://localhost:5432/postgres}"
: "${DIDDAEMON_DATABASE:=diddaemon_local_test}"
: "${DIDDAEMON_STATE_DIR:=$PWD/.data/local}"
: "${DIDDAEMON_PORT:=8000}"
: "${DIDDAEMON_AGENT_PORT:=8101}"
: "${DIDDAEMON_CUSTODY_PORT:=8102}"
: "${DIDDAEMON_REGISTRY_PORT:=8100}"
: "${DIDDAEMON_REGISTRY_SOURCE_PORT:=8103}"
: "${DIDDAEMON_ALLOWED_ORIGINS:=http://127.0.0.1:5173}"
: "${DIDDAEMON_SIGNUP_GRANTS:=}"
: "${DIDDAEMON_OPERATOR_INCEPTION:=}"
: "${DIDDAEMON_INSTALL:=1}"

[[ "$DIDDAEMON_DATABASE" == *_test ]] || {
  echo "Email capture needs a database name ending in _test" >&2
  exit 1
}
origin="http://127.0.0.1:$DIDDAEMON_PORT"
database_url="${DIDDAEMON_PG_ADMIN_URL%/*}/$DIDDAEMON_DATABASE"

# An open agent holds about 31 file descriptors; macOS gives a shell 256.
(( $(ulimit -n) >= 65536 )) || ulimit -n 65536 || {
  echo "Cannot raise the open-file limit to 65536" >&2
  exit 1
}

# 1. Refuse to start a second copy on the same ports.
for port in "$DIDDAEMON_PORT" "$DIDDAEMON_AGENT_PORT" "$DIDDAEMON_CUSTODY_PORT" \
  "$DIDDAEMON_REGISTRY_PORT" "$DIDDAEMON_REGISTRY_SOURCE_PORT"; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN > /dev/null 2>&1; then
    echo "Port $port is already in use" >&2
    exit 1
  fi
done

# 2. Database and state directory, reset together: the role stores in the
#    state directory and the rows in the database refer to each other.
if [[ "$reset" == true ]]; then
  psql "$DIDDAEMON_PG_ADMIN_URL" -qc "DROP DATABASE IF EXISTS \"$DIDDAEMON_DATABASE\" WITH (FORCE)"
  rm -rf "$DIDDAEMON_STATE_DIR"
fi
exists="$(psql "$DIDDAEMON_PG_ADMIN_URL" -Atc \
  "SELECT 1 FROM pg_database WHERE datname = '$DIDDAEMON_DATABASE'")"
if [[ "$exists" != 1 ]]; then
  psql "$DIDDAEMON_PG_ADMIN_URL" -qc "CREATE DATABASE \"$DIDDAEMON_DATABASE\""
  rm -rf "$DIDDAEMON_STATE_DIR"
fi
mkdir -p "$DIDDAEMON_STATE_DIR"
chmod 700 "$DIDDAEMON_STATE_DIR"

# 3. The checkout's locked packages and its web pages.
setup="$DIDDAEMON_STATE_DIR/setup.log"
install=(npm ci --no-audit --no-fund)
[[ "$DIDDAEMON_INSTALL" == 0 ]] && install=(true)
if ! ("${install[@]}" && npm run build:web) > "$setup" 2>&1; then
  tail -40 "$setup" >&2
  echo "Setup failed; full log: $setup" >&2
  exit 1
fi

# 4. The HTTPS source in front of the registry port, at its fixed port with the
#    CA kept in the state directory; it writes {url, caFile} once it listens.
source_file="$DIDDAEMON_STATE_DIR/registry-source.json"
source_log="$DIDDAEMON_STATE_DIR/registry-source.log"
rm -f "$source_file"
deno run -A ops/local-registry-source.ts "$DIDDAEMON_REGISTRY_SOURCE_PORT" \
  "$DIDDAEMON_REGISTRY_PORT" "$DIDDAEMON_STATE_DIR/registry-tls" "$source_file" \
  > "$source_log" 2>&1 &
source_pid=$!
server=""
stop() {
  kill $server "$source_pid" 2> /dev/null || true
  wait $server "$source_pid" 2> /dev/null || true
}
trap stop EXIT INT TERM
for ((attempt = 0; attempt < 60; attempt++)); do
  [[ -s "$source_file" ]] && break
  kill -0 "$source_pid" 2> /dev/null || break
  sleep 0.5
done
[[ -s "$source_file" ]] || {
  tail -20 "$source_log" >&2
  echo "The HTTPS registry source did not start; full log: $source_log" >&2
  exit 1
}

# 5. Start the service.
initialize=0
[[ -f "$DIDDAEMON_STATE_DIR/runtime.json" ]] || initialize=1
log="$DIDDAEMON_STATE_DIR/server.log"
(
  export DATABASE_URL="$database_url"
  export DIDDAEMON_DATA_DIR="$DIDDAEMON_STATE_DIR/data"
  export DIDDAEMON_SECRET_FILE="$DIDDAEMON_STATE_DIR/runtime.json"
  export DIDDAEMON_INITIALIZE_SECRETS="$initialize"
  export PUBLIC_ORIGIN="$origin" HOST=127.0.0.1 PORT="$DIDDAEMON_PORT"
  export DIDDAEMON_ENV=test DIDDAEMON_TEST_EMAIL_CAPTURE=1
  export DIDDAEMON_AGENT_PORT DIDDAEMON_CUSTODY_PORT DIDDAEMON_REGISTRY_PORT
  DIDDAEMON_REGISTRY_URL="$(node -p 'require(process.argv[1]).url' "$source_file")"
  DIDDAEMON_REGISTRY_SOURCE_CA="$(node -p 'require(process.argv[1]).caFile' "$source_file")"
  export DIDDAEMON_REGISTRY_URL DIDDAEMON_REGISTRY_SOURCE_CA
  export DIDDAEMON_ALLOWED_ORIGINS DIDDAEMON_SIGNUP_GRANTS DIDDAEMON_OPERATOR_INCEPTION
  exec deno task start
) > "$log" 2>&1 &
server=$!

# 6. Ready when /readyz answers ok.
for ((attempt = 0; attempt < 180; attempt++)); do
  if ! kill -0 "$server" 2> /dev/null; then
    tail -50 "$log" >&2
    echo "diddaemon exited during startup; full log: $log" >&2
    exit 1
  fi
  if curl -fsS "$origin/readyz" > /dev/null 2>&1; then
    echo "diddaemon $(git rev-parse --short HEAD) ready at $origin (log: $log)"
    echo "Captured email: $origin/__test/emails?email=<address>"
    wait "$server"
    exit $?
  fi
  sleep 1
done
tail -50 "$log" >&2
echo "diddaemon did not become ready within 180 s; full log: $log" >&2
exit 1
