#!/bin/sh
# CM-72 drill: `docker compose down` (volumes kept), `up -d --wait`, then wait for the first INSIDE or OUTSIDE
# decision made after the restart. Turn monitoring on for a child first. Fails when the total passes 300 s.
# Another stack: set COMPOSE_PROJECT_NAME and COMPOSE_ENV_FILES first.
set -eu
cd "$(dirname "$0")/.."
LIMIT=300
# A fresh stack has no pgtools image yet: a run would build it and print the build on stdout, into the captured
# output. So build first, all output to stderr; --no-deps keeps a run from building or starting other services.
docker compose build -q pgtools >&2
sql() { docker compose run --rm -T --no-deps pgtools psql -X -q -v ON_ERROR_STOP=1 -tA -d clms -c "$1" 2>/dev/null; }

open=$(sql "SELECT count(*) FROM monitoring_sessions WHERE stopped_at IS NULL") || {
  echo "stack not reachable: start it with docker compose up -d --wait" >&2
  exit 2
}
[ "$open" -gt 0 ] || { echo "turn monitoring on for a child first" >&2; exit 2; }
# Decision ids only grow, so a larger id was written after the restart; no clock compare between host and database.
last=$(sql "SELECT coalesce(max(id), 0) FROM decisions")

t0=$(date +%s)
docker compose down
t1=$(date +%s)
docker compose up -d --wait --wait-timeout "$LIMIT"
t2=$(date +%s)
until [ -n "$(sql "SELECT 1 FROM decisions WHERE id > $last AND result IN ('INSIDE', 'OUTSIDE') LIMIT 1" || true)" ]; do
  [ $(($(date +%s) - t0)) -le "$LIMIT" ] || { echo "no decision within $LIMIT s" >&2; exit 1; }
  sleep 2
done
t3=$(date +%s)

echo "down:           $((t1 - t0)) s"
echo "up --wait:      $((t2 - t1)) s"
echo "first decision: $((t3 - t2)) s after up"
echo "total:          $((t3 - t0)) s (limit $LIMIT s)"
[ $((t3 - t0)) -le "$LIMIT" ]
