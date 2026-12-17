#!/usr/bin/env bash
# Run the Caddyfile, unchanged, in front of a stand-in upstream and check what the
# KERI roles and the signed API need from the proxy: streams are not buffered, large bodies
# pass where they must and are refused where they must not, and the headers stay. The image only
# supplies Deno (the upstream) and curl (the client); no database or secrets are involved.
set -euo pipefail
cd "$(dirname "$0")/.."
image="${1:?A runtime image with deno and curl is required}"
caddy_image="$(sed -n 's/^ *image: *\(caddy:[^ ]*\)$/\1/p' ops/compose.yaml)"
suffix="${GITHUB_RUN_ID:-$$}-${RANDOM}"
network="diddaemon-caddy-test-$suffix"
fixture="$(mktemp -d)"
# mktemp makes it private to this user; the image runs as its own user and must read it.
chmod 755 "$fixture"
cleanup() {
  docker rm -f "$network-upstream" "$network-caddy" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf "$fixture"
}
trap cleanup EXIT
cat > "$fixture/upstream.ts" <<'TS'
// A mailbox poll answers its headers at once and then one event every 200 ms for 3 seconds.
Deno.serve({ hostname: "0.0.0.0", port: 8000 }, async (request) => {
  const path = new URL(request.url).pathname;
  if (path === "/keri/agent/stream") {
    const body = new ReadableStream({
      async start(controller) {
        for (let i = 0; i < 15; i++) {
          controller.enqueue(new TextEncoder().encode(`event: ${i}\n\n`));
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }
  const size = (await request.arrayBuffer()).byteLength;
  return new Response(JSON.stringify({ path, size }), {
    headers: { "content-type": "application/json", server: "upstream" },
  });
});
TS
docker network create "$network" >/dev/null
docker run --detach --name "$network-upstream" --network "$network" \
  --volume "$fixture:/fixture:ro" "$image" deno run -A /fixture/upstream.ts >/dev/null
docker run --detach --name "$network-caddy" --network "$network" \
  --volume "$PWD/ops/Caddyfile:/etc/caddy/Caddyfile:ro" \
  -e DIDDAEMON_SITE=http://:8080 -e "DIDDAEMON_UPSTREAM=$network-upstream:8000" \
  "$caddy_image" >/dev/null
client() { docker run --rm --network "$network" --entrypoint curl "$image" "$@"; }
base="http://$network-caddy:8080"
for ((attempt=0; attempt<60; attempt++)); do
  client --silent --fail "$base/v1/probe" >/dev/null 2>&1 && break
  sleep 1
done
client --silent --fail "$base/v1/probe" >/dev/null
fail() { echo "$1" >&2; exit 1; }
head_of() { client --silent --dump-header - --output /dev/null "$@"; }

# Security headers stay and the proxy's own identity is not exposed.
headers="$(head_of "$base/v1/probe")"
grep -qi '^x-content-type-options: nosniff' <<< "$headers" || fail 'nosniff header missing'
grep -qi '^x-frame-options: DENY' <<< "$headers" || fail 'frame header missing'
grep -qi '^referrer-policy: no-referrer' <<< "$headers" || fail 'referrer header missing'
! grep -qi '^server:' <<< "$headers" || fail 'a Server header leaked'

# The app's internal surface is never routed.
for path in /internal/x /identity; do
  [[ "$(client --silent --output /dev/null --write-out '%{http_code}' "$base$path")" == 404 ]] ||
    fail "$path was routed to the app"
done

# A mailbox stream reaches the client chunk by chunk, not when it ends.
first="$(docker run --rm --network "$network" --entrypoint bash "$image" -c '
  start=$(date +%s%N)
  curl --silent --no-buffer "$0/keri/agent/stream" | head -n 1 > /dev/null
  echo $(( ($(date +%s%N) - start) / 1000000 ))' "$base")"
(( first < 1000 )) || fail "the first stream event took ${first} ms; the stream is buffered"
echo "mailbox stream first event after ${first} ms (stream lasts 3000 ms)"
total="$(client --silent --no-buffer "$base/keri/agent/stream" | grep -c '^event:')"
(( total == 15 )) || fail "the stream delivered $total of 15 events"

# Every route is bounded to 1 MB at the proxy.
head -c 900000 /dev/zero > "$fixture/under-1mb"
head -c 2000000 /dev/zero > "$fixture/over-1mb"
docker_post() {
  docker run --rm --network "$network" --volume "$fixture:/fixture:ro" --entrypoint curl "$image" \
    --silent --output /dev/null --write-out '%{http_code}' --request POST \
    --data-binary "@/fixture/$1" "$base$2"
}
[[ "$(docker_post under-1mb /keri/custody/aid)" == 200 ]] || fail 'a 900 kB KERI post was refused'
[[ "$(docker_post over-1mb /keri/custody/aid)" == 413 ]] || fail 'a 2 MB KERI post was accepted'
[[ "$(docker_post under-1mb /v1/test)" == 200 ]] || fail 'a 900 kB API post was refused'
[[ "$(docker_post over-1mb /v1/test)" == 413 ]] || fail 'a 2 MB API post was accepted'
[[ "$(docker_post over-1mb /signup)" == 413 ]] || fail 'a 2 MB post to a page was accepted'

# Compression applies to the API and pages, never to KERI traffic.
keri="$(head_of --header 'Accept-Encoding: gzip' "$base/keri/agent/aid")"
grep -qi '^content-encoding:' <<< "$keri" && fail 'KERI traffic was compressed'
printf 'Caddyfile passes streams unbuffered, bounds bodies per route and keeps its headers.\n'
