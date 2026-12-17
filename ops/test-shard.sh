#!/usr/bin/env bash
# Run one share of the whole test suite, so CI can run the shares at the same time.
# Every test file belongs to exactly one share: files are dealt out in name order.
#
# Usage: ops/test-shard.sh SHARE SHARES          ops/test-shard.sh 1 3
#        ops/test-shard.sh SHARE SHARES --list   name the files without running them
#
# Needs DIDDAEMON_TEST_DATABASE_URL, as `deno task test:all` does.
set -euo pipefail
cd "$(dirname "$0")/.."

share="${1:?Which share, from 1}"
shares="${2:?How many shares}"
[[ "$share" =~ ^[1-9][0-9]*$ && "$shares" =~ ^[1-9][0-9]*$ ]] && (( share <= shares )) || {
  echo "Share must be 1 to $shares, not $share" >&2
  exit 1
}

# The same files as `test:all` in deno.json.
files=(tests/*_test.ts tests/ports/*_test.ts tests/app/*_test.ts)
mine=()
for index in "${!files[@]}"; do
  if (( index % shares == share - 1 )); then mine+=("${files[index]}"); fi
done

if [[ "${3:-}" == --list ]]; then
  printf '%s\n' "${mine[@]}"
  exit
fi
echo "Share $share of $shares: ${#mine[@]} of ${#files[@]} test files"
deno test -A --unstable-ffi "${mine[@]}"
