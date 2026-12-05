#!/bin/sh
# Usage: scripts/db-restore.sh <file.dump> [database=clms]
# Restores a backup into an empty database (D8-8): creates it when missing, never overwrites a database with tables.
# Another stack: set COMPOSE_PROJECT_NAME and COMPOSE_ENV_FILES first.
set -eu
export LC_ALL=C
cd "$(dirname "$0")/.."
file=${1:-}
db=${2:-clms}
[ -f "$file" ] || { echo "usage: scripts/db-restore.sh <file.dump> [database]; no such file: $file" >&2; exit 2; }
# The name goes into SQL text, so only a plain lower-case identifier passes.
case $db in
  '' | [!a-z_]* | *[!a-z0-9_]*) echo "database name must match [a-z_][a-z0-9_]*: $db" >&2; exit 2 ;;
esac
pg() { docker compose run --rm -T pgtools "$@"; }
sql() { pg psql -X -q -v ON_ERROR_STOP=1 -tA -d "$1" -c "$2"; }

if [ -z "$(sql postgres "SELECT 1 FROM pg_database WHERE datname = '$db'")" ]; then
  sql postgres "CREATE DATABASE $db"
fi
used=$(sql "$db" "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'")
if [ "$used" != 0 ]; then
  echo "refused: database $db already holds $used relations in schema public; restore into an empty database" >&2
  exit 1
fi
pg pg_restore --no-owner --exit-on-error -d "$db" < "$file"
sql "$db" "SELECT table_name || ' ' || (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', table_name), false, true, '')))[1]
           FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1"
