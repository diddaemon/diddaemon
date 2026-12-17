#!/usr/bin/env bash
# Build the @diddaemon/client package into package/dist: the browser client
# (src/client), request signing and the Tenancy API caller, compiled to
# JavaScript with declarations. See package/README.md.
#
# Usage: ops/build-package.sh
#
# The sources import cesr-ts by its deno.json alias `cesr`; the package names
# it `cesr-ts`, so consumers need no alias. Run `npm pack` or `npm publish`
# from package/ afterwards.
set -euo pipefail
cd "$(dirname "$0")/.."

node ops/check-package-deps.mjs
rm -rf package/dist
node node_modules/typescript/bin/tsc -p package/tsconfig.json

# The `cesr` alias becomes the package's real name, in code and declarations.
find package/dist -type f \( -name '*.js' -o -name '*.d.ts' \) -print0 |
  xargs -0 perl -pi -e 's/(from |import\()"cesr"/$1"cesr-ts"/g'

if grep -rqE '(from |import\()"cesr"' package/dist; then
  echo "package/dist still imports the cesr alias" >&2
  exit 1
fi
# npm packs the LICENSE it finds beside package.json.
cp LICENSE package/LICENSE
echo "Built package/dist"
