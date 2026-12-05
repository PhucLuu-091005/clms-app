#!/bin/sh
# Writes backups/clms-<UTC time>.dump: pg_dump -Fc of clms through `db` (D8-8). On demand only.
# Another stack: set COMPOSE_PROJECT_NAME and COMPOSE_ENV_FILES first.
set -eu
cd "$(dirname "$0")/.."
mkdir -p backups
file=backups/clms-$(date -u +%Y%m%dT%H%M%SZ).dump
trap 'rm -f "$file.part"' EXIT
docker compose run --rm -T pgtools pg_dump -Fc -d clms > "$file.part"
mv "$file.part" "$file"
echo "$file"
