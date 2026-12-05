#!/bin/sh
# Usage: scripts/db-restore.sh <file.dump> [database=clms]
# Restores a backup into an empty database (D8-8): creates it when missing, never overwrites a database with tables.
# Needs the stack (at least `db`) running. Another stack: set COMPOSE_PROJECT_NAME and COMPOSE_ENV_FILES first.
set -eu
export LC_ALL=C
file=${1:-}
db=${2:-clms}
[ -f "$file" ] || { echo "usage: scripts/db-restore.sh <file.dump> [database]; no such file: $file" >&2; exit 2; }
# Resolved before the cd below, so a path relative to the caller's directory works.
case $file in /*) ;; *) file=$PWD/$file ;; esac
# The name goes into SQL text, so only a plain lower-case identifier passes.
case $db in
  '' | [!a-z_]* | *[!a-z0-9_]*) echo "database name must match [a-z_][a-z0-9_]*: $db" >&2; exit 2 ;;
esac
cd "$(dirname "$0")/.."
# A fresh stack has no pgtools image yet: a run would build it and print the build on stdout, into the captured
# output. So build first, all output to stderr; --no-deps keeps a run from building or starting other services.
docker compose build -q pgtools >&2
pg() { docker compose run --rm -T --no-deps pgtools "$@"; }
sql() { pg psql -X -q -v ON_ERROR_STOP=1 -tA -d "$1" -c "$2"; }

created=
if [ -z "$(sql postgres "SELECT 1 FROM pg_database WHERE datname = '$db'")" ]; then
  sql postgres "CREATE DATABASE $db"
  created=1
fi
used=$(sql "$db" "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'")
if [ "$used" != 0 ]; then
  echo "refused: database $db already holds $used relations in schema public; restore into an empty database" >&2
  exit 1
fi
# A failed restore leaves a partly filled database that every later run refuses.
if ! pg pg_restore --no-owner --exit-on-error -d "$db" < "$file"; then
  if [ -n "$created" ]; then
    sql postgres "DROP DATABASE $db"
    echo "restore failed; dropped the database $db that this run created" >&2
  else
    echo "restore failed; database $db is partly filled: drop it, create it empty, then run this again" >&2
  fi
  exit 1
fi
sql "$db" "SELECT table_name || ' ' || (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', table_name), false, true, '')))[1]
           FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1"
