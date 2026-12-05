#!/bin/sh
# Writes backups/clms-<UTC time>.dump: pg_dump -Fc of clms through `db` (D8-8). On demand only.
# Needs the stack (at least `db`) running. Another stack: set COMPOSE_PROJECT_NAME and COMPOSE_ENV_FILES first.
set -eu
cd "$(dirname "$0")/.."
mkdir -p backups
file=backups/clms-$(date -u +%Y%m%dT%H%M%SZ).dump
trap 'rm -f "$file.part"' EXIT
# A fresh stack has no pgtools image yet: a run would build it and print the build on stdout, into the captured
# output. So build first, all output to stderr; --no-deps keeps a run from building or starting other services.
docker compose build -q pgtools >&2
docker compose run --rm -T --no-deps pgtools pg_dump -Fc -d clms > "$file.part"
mv "$file.part" "$file"
echo "$file"
