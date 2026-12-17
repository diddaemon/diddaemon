#!/usr/bin/env bash
# Exercise the actual runtime user and Compose filesystem/security boundary.
set -euo pipefail
: "${DIDDAEMON_TEST_DATABASE_URL:?An isolated runtime test database is required}"
image="${1:?A locally built runtime image is required}"
name="diddaemon-runtime-test-${GITHUB_RUN_ID:-$$}-${RANDOM}"
volume="$name-data"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker volume create "$volume" >/dev/null
docker run --detach --name "$name" --init --read-only \
  --network "${DIDDAEMON_TEST_DOCKER_NETWORK:-host}" \
  --security-opt no-new-privileges:true --cap-drop ALL \
  --tmpfs /tmp:rw,noexec,nosuid,size=128m --memory 3g --cpus 2 --pids-limit 256 \
  --volume "$volume:/var/lib/diddaemon" \
  -e DATABASE_URL="$DIDDAEMON_TEST_DATABASE_URL" \
  -e DIDDAEMON_SECRET_FILE=/var/lib/diddaemon/runtime-secrets.json \
  -e DIDDAEMON_INITIALIZE_SECRETS=1 -e DIDDAEMON_ENV=test \
  -e DIDDAEMON_TEST_EMAIL_CAPTURE=1 -e DIDDAEMON_ALLOWED_ORIGINS=http://127.0.0.1:8002 \
  -e HOST=127.0.0.1 -e PORT=8001 -e PUBLIC_ORIGIN=http://127.0.0.1:8001 \
  "$image" >/dev/null
await_ready() {
  for ((attempt=0; attempt<180; attempt++)); do
    if [[ "$(docker inspect --format '{{.State.Running}}' "$name")" != true ]]; then
      docker logs "$name"
      return 1
    fi
    if docker exec "$name" curl --fail --silent http://127.0.0.1:8001/readyz >/dev/null; then
      return 0
    fi
    sleep 1
  done
  docker logs "$name"
  echo 'Runtime did not become ready within 180 seconds' >&2
  return 1
}
await_ready
[[ "$(docker exec "$name" id -u)" != 0 ]]
[[ "$(docker exec "$name" stat -c %a /var/lib/diddaemon/runtime-secrets.json)" == 600 ]]
# The supervisor runs the billing worker and the three KERI roles as children.
processes="$(docker exec "$name" sh -c 'for f in /proc/[0-9]*/cmdline; do tr "\0" " " < "$f"; echo; done' 2>/dev/null)"
for expected in 'src/runtime/worker.ts' 'src/roles/process.ts agent' 'src/roles/process.ts custody' 'src/roles/process.ts registry'; do
  grep -Fq -- "$expected" <<< "$processes" || { echo "No process runs $expected" >&2; docker logs "$name"; exit 1; }
done
if grep -Fq -- 'src/roles/process.ts mailbox' <<< "$processes"; then echo 'A mailbox role runs' >&2; exit 1; fi
local_get() { docker exec "$name" curl --silent --show-error "$@"; }
local_get --fail http://127.0.0.1:8001/v1/config > /dev/null
# The forwarded prefixes reach their roles unchanged: the agent and custody listeners refuse an AID
# they do not hold, there is no shared mailbox prefix, and a stranger's browser origin is refused
# before the role is asked.
unknown="D$(printf 'A%.0s' {1..43})"
[[ "$(local_get --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:8001/keri/agent/default/$unknown")" == 404 ]]
[[ "$(local_get --output /dev/null --write-out '%{http_code}' --request POST --header 'content-type: application/cesr' --data x "http://127.0.0.1:8001/keri/custody/default/$unknown")" == 404 ]]
[[ "$(local_get --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:8001/keri/mailbox/default/$unknown")" == 404 ]]
[[ "$(local_get --output /dev/null --write-out '%{http_code}' --header 'Origin: https://stranger.example' "http://127.0.0.1:8001/keri/agent/default/$unknown")" == 403 ]]
# Read the headers whole before matching: grep -q stops at the match, and under pipefail the
# SIGPIPE it leaves curl fails the check.
headers="$(local_get --dump-header - --output /dev/null --header 'Origin: http://127.0.0.1:8002' "http://127.0.0.1:8001/keri/agent/default/$unknown")"
grep -Fqi 'access-control-allow-origin: http://127.0.0.1:8002' <<< "$headers"
# Role keystores live in the volume and the secrets file survives a restart.
docker exec "$name" test ! -e /var/lib/diddaemon/roles/mailbox
before="$(docker exec "$name" sha256sum /var/lib/diddaemon/runtime-secrets.json)"
docker restart --time 30 "$name" >/dev/null
await_ready
after="$(docker exec "$name" sha256sum /var/lib/diddaemon/runtime-secrets.json)"
[[ "$before" == "$after" ]]
# The Compose limits are 3 GiB and 256 pids (threads count). Fail before they bind (two thirds).
peak_memory="$(docker exec "$name" cat /sys/fs/cgroup/memory.peak)"
peak_pids="$(docker exec "$name" cat /sys/fs/cgroup/pids.peak)"
printf 'Peak since start: %d MiB of 3072, %d of 256 pids.\n' "$((peak_memory / 1048576))" "$peak_pids"
(( peak_memory < 2048 * 1048576 && peak_pids < 192 ))
printf 'Nonroot read-only runtime runs the worker and two KERI roles, forwards /keri, and keeps secrets across restart.\n'
