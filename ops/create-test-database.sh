#!/usr/bin/env bash
# Create an empty database for one check on the PostgreSQL server of a test URL.
# Usage: ops/create-test-database.sh postgres://user:password@host:port/existing_db new_db_name_test
set -euo pipefail
url="${1:?A PostgreSQL URL of an existing database is required}"
name="${2:?A name for the new database is required}"
[[ "$name" =~ ^[a-z][a-z0-9_]*_test$ ]] || { echo 'The name must be lowercase and end in _test' >&2; exit 1; }
psql "$url" --no-psqlrc --set ON_ERROR_STOP=1 --command "DROP DATABASE IF EXISTS $name" --command "CREATE DATABASE $name"
