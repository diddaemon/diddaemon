#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
for script in ops/*.sh; do bash -n "$script"; done
bash ops/check-action-pins.sh
# Every setting the code reads is named in the example environment.
missing=0
while IFS= read -r name; do
  grep -Eq "^#? ?$name=" ops/app.env.example || grep -Eq "^#   .*\b$name\b" ops/app.env.example || {
    echo "ops/app.env.example does not name $name" >&2
    missing=1
  }
done < <(grep -rhoE '"(DIDDAEMON_[A-Z_]+|STRIPE_[A-Z_]+|RESEND_API_KEY|PUBLIC_ORIGIN|DATABASE_URL|HOST|PORT)"' src |
  tr -d '"' | sort -u)
for role in AGENT CUSTODY REGISTRY; do
  for setting in PORT URL; do
    grep -Eq "^#? ?DIDDAEMON_${role}_${setting}=" ops/app.env.example || {
      echo "ops/app.env.example does not name DIDDAEMON_${role}_${setting}" >&2
      missing=1
    }
  done
done
(( missing == 0 ))
# Some Compose versions still stat env_file with --no-env-resolution. Validate
# against a disposable empty file.
test_env="$(mktemp)"
trap 'rm -f "$test_env"' EXIT
DIDDAEMON_APP_ENV_FILE="$test_env" DIDDAEMON_SITE=diddaemon.example.test POSTGRES_PASSWORD=check \
  docker compose -f ops/compose.yaml config --no-env-resolution --quiet
# The proxy configuration parses and is formatted, using the pinned image Compose runs.
caddy_image="$(sed -n 's/^ *image: *\(caddy:[^ ]*\)$/\1/p' ops/compose.yaml)"
docker run --rm --volume "$PWD/ops/Caddyfile:/etc/caddy/Caddyfile:ro" \
  -e DIDDAEMON_SITE=diddaemon.example.test "$caddy_image" \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile > /dev/null 2>&1
[[ -z "$(docker run --rm --volume "$PWD/ops/Caddyfile:/etc/caddy/Caddyfile:ro" "$caddy_image" \
  caddy fmt --diff /etc/caddy/Caddyfile 2>&1 | grep -E '^[-+]' || true)" ]] || { echo 'ops/Caddyfile is not caddy fmt clean' >&2; exit 1; }
git diff --check
