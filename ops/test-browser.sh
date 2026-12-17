#!/usr/bin/env bash
# Run only in a disposable checked image. Requests reach the real backend; only outbound
# email delivery is captured by the guarded test service.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# -eq 0 ]] || { echo 'No arguments expected' >&2; exit 1; }
: "${DIDDAEMON_TEST_DATABASE_URL:?A test database URL is required}"
port="${DIDDAEMON_TEST_PORT:-8000}"
[[ "$port" =~ ^[0-9]+$ ]] && (( port >= 1 && port <= 65535 )) || { echo "Invalid browser test port" >&2; exit 1; }
export DATABASE_URL="$DIDDAEMON_TEST_DATABASE_URL"
export DIDDAEMON_DATA_DIR
DIDDAEMON_DATA_DIR="$(mktemp -d /tmp/diddaemon-browser.XXXXXX)"
export DIDDAEMON_SECRET_FILE="$DIDDAEMON_DATA_DIR/runtime.json"
export PUBLIC_ORIGIN="http://127.0.0.1:$port" HOST=127.0.0.1 PORT="$port"
export DIDDAEMON_ENV=test DIDDAEMON_TEST_EMAIL_CAPTURE=1 DIDDAEMON_INITIALIZE_SECRETS=1
export DIDDAEMON_BASE_URL="$PUBLIC_ORIGIN" CI=true
# The relying party's origin tests/browser/second-origin.spec.ts and manager-rotation.spec.ts serve
# their pages from.
export DIDDAEMON_RP_ORIGIN="http://127.0.0.1:$((port + 1))"
export DIDDAEMON_ALLOWED_ORIGINS="$DIDDAEMON_RP_ORIGIN"
# The operator the browser specs sign as (manager-rotation registers a tenant; wallet-demo and
# reconstitution pin their schema in `default`): the inception of its fixed test seed
# (tests/browser/tenant-manager.ts prints it).
export DIDDAEMON_OPERATOR_INCEPTION="eyJ2IjoiS0VSSUNBQUNBQUpTT05BQURfLiIsInQiOiJpY3AiLCJkIjoiRUgybHpVbGtmR2tPdTB2VkhUWE5DQ3pFM3M1ZmlDU3pENmlzS1RBNDZqYlAiLCJpIjoiQk9wS2JHUGluRklLdnZWUWV4TXV4Zm1WUjNhdXZyNTdra0llNm1rVVJ0SXMiLCJzIjoiMCIsImt0IjoiMSIsImsiOlsiQk9wS2JHUGluRklLdnZWUWV4TXV4Zm1WUjNhdXZyNTdra0llNm1rVVJ0SXMiXSwibnQiOiIwIiwibiI6W10sImJ0IjoiMCIsImIiOltdLCJjIjpbXSwiYSI6W119LUtBV0FBQUZRdnhualRPLW16RDN0djROdldXMldjRHJsM0VuLTNYbEpQWkZnaGNxQjh4SnVYLVpqMTAzdmlVZmJZakU4SkpGRXUwbktQem96MEJyVEt1Z1ZId0w="
# The service-led accounts tests/browser/wallet-demo.spec.ts and tests/browser/reconstitution.spec.ts
# sign up.
export DIDDAEMON_SIGNUP_GRANTS="issuer@example.test=service:issue:Example Issuer;verifier@example.test=service:verify:Example Verifier;reconstitution-issuer@example.test=service:issue,verify:Reconstitution Issuer"
server_pid=""
source_pid=""
cleanup() {
  status=$?
  if [[ -n "$source_pid" ]]; then
    kill "$source_pid" 2>/dev/null || true
    wait "$source_pid" 2>/dev/null || true
  fi
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  if (( status != 0 )) && [[ -f "$DIDDAEMON_DATA_DIR/server.log" ]]; then
    # This harness starts only the guarded test backend with generated fixture keys.
    # Emit runtime progress/errors, never environment values or captured email proofs.
    echo '--- Browser fixture backend diagnostics ---' >&2
    tail -100 "$DIDDAEMON_DATA_DIR/server.log" >&2
  fi
  rm -rf "$DIDDAEMON_DATA_DIR"
}
trap cleanup EXIT
# The baseline migration initializes an empty database. Check only; never clear data to make
# this gate pass.
deno eval '
  import postgres from "postgres";
  const raw = Deno.env.get("DIDDAEMON_TEST_DATABASE_URL");
  const url = new URL(raw);
  if (!url.pathname.endsWith("_test")) throw new Error("Browser acceptance requires a test database");
  const sql = postgres(raw, { max: 1, connect_timeout: 5, connection: { statement_timeout: 5000 }, onnotice() {} });
  try {
    const [row] = await sql`SELECT count(*)::int n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relkind IN (${"r"}, ${"p"}) AND n.nspname NOT LIKE ${"pg_%"} AND n.nspname<>${"information_schema"}`;
    if (row.n !== 0) throw new Error("Browser acceptance requires an empty database before runtime startup");
    console.log("Verified empty database before browser runtime startup");
  } finally { await sql.end(); }
'
# The gateway serves the built pages; without the bundle every page answers 503.
npm run build:web
node node_modules/@playwright/test/cli.js install --with-deps chromium
# The observers pull the registry role only over HTTPS, and this harness's origin is plain HTTP:
# serve the registry role through the HTTPS listener of tests/helpers/tls.ts and point the
# runtime's registry URL and trust anchor at it. The gateway's supervisor creates the three role
# logins itself (DATABASE_URL's login may create roles), each owning its own schema.
registry_port="${DIDDAEMON_REGISTRY_PORT:-8100}"
source_file="$DIDDAEMON_DATA_DIR/registry-source.json"
deno run -A ops/browser-registry-source.ts "$registry_port" "$source_file" \
  > "$DIDDAEMON_DATA_DIR/registry-source.log" 2>&1 &
source_pid=$!
for ((attempt=0; attempt<60; attempt++)); do
  [[ -f "$source_file" ]] && break
  if ! kill -0 "$source_pid" 2>/dev/null; then
    cat "$DIDDAEMON_DATA_DIR/registry-source.log" >&2
    echo 'Browser acceptance blocked: the HTTPS registry source did not start' >&2
    exit 1
  fi
  sleep 1
done
[[ -f "$source_file" ]] || { echo 'Browser acceptance blocked: no HTTPS registry source' >&2; exit 1; }
DIDDAEMON_REGISTRY_URL="$(deno eval 'console.log(JSON.parse(Deno.readTextFileSync(Deno.args[0])).url)' "$source_file")"
DIDDAEMON_REGISTRY_SOURCE_CA="$(deno eval 'console.log(JSON.parse(Deno.readTextFileSync(Deno.args[0])).caFile)' "$source_file")"
export DIDDAEMON_REGISTRY_URL DIDDAEMON_REGISTRY_SOURCE_CA
deno run -A --unstable-ffi src/runtime/main.ts > "$DIDDAEMON_DATA_DIR/server.log" 2>&1 &
server_pid=$!
ready=false
for ((attempt=0; attempt<180; attempt++)); do
  if ! kill -0 "$server_pid" 2>/dev/null; then
    cat "$DIDDAEMON_DATA_DIR/server.log"
    exit 1
  fi
  # Another process may own the port. Require this process to announce its bound listener
  # before trusting HTTP. /readyz also waits for the two KERI roles.
  if grep -Fq "diddaemon development service listening;" "$DIDDAEMON_DATA_DIR/server.log" &&
    curl --fail --silent "$PUBLIC_ORIGIN/readyz" > /dev/null &&
    curl --fail --silent "$PUBLIC_ORIGIN/v1/config" > /dev/null; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "$ready" != true ]]; then
  cat "$DIDDAEMON_DATA_DIR/server.log"
  echo 'Browser acceptance blocked: backend did not become ready' >&2
  exit 1
fi
# second-origin.spec.ts and manager-rotation.spec.ts both serve their relying party's page from
# DIDDAEMON_RP_ORIGIN, so one worker runs the specs one after the other.
npm run test:browser -- --retries=0 --workers=1
