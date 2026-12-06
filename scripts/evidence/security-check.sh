#!/bin/sh
# CM-73 (D10-6): live security checks on a running stack: IDOR, rate limits, HTTPS. Prints PASS or FAIL per check and
# exits 1 on any FAIL. Another stack: set COMPOSE_PROJECT_NAME and COMPOSE_ENV_FILES, and the LB*_PORT values of its
# env file. Takes up to 1.5 min: the rate-limit checks wait for a fresh minute window, so earlier calls do not count.
set -eu
cd "$(dirname "$0")/../.."
https1=https://localhost:${LB1_HTTPS_PORT:-18443}
https2=https://localhost:${LB2_HTTPS_PORT:-18444}
http1=http://localhost:${LB1_HTTP_PORT:-18080}
http2=http://localhost:${LB2_HTTP_PORT:-18081}
email=${CHECK_EMAIL:-parent.a@clms.test}
password=${CHECK_PASSWORD:-Clms-demo-2026}
other_email=${CHECK_OTHER_EMAIL:-parent.b@clms.test}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
failures=0

pass() { echo "PASS $*"; }
fail() {
  echo "FAIL $*"
  failures=$((failures + 1))
}
sql() { docker compose exec -T db psql -h 127.0.0.1 -U clms -d clms -tA -c "$1"; }
# Prints the status code (000 when nothing answers); the headers go to $tmp/headers. The demo certificate is self-signed.
call() {
  method=$1 url=$2
  shift 2
  : > "$tmp/headers"
  curl -sk --max-time 10 -X "$method" -D "$tmp/headers" -o "$tmp/body" -w '%{http_code}' "$@" "$url" || true
}
header() { tr -d '\r' < "$tmp/headers" | grep -i "^$1:" | head -1 | cut -d' ' -f2- || true; }
login() { call POST "$https1/api/auth/login" -H 'content-type: application/json' -d "{\"email\":\"$1\",\"password\":\"$2\"}"; }
# The limits count per fixed minute (rate-limit.ts), so a burst that starts at second 1 stays in one window.
next_minute() { sleep $((61 - $(date +%S | sed 's/^0//'))); }

echo "== HTTPS and redirect (SEC-2)"
for pair in "$http1 $https1" "$http2 $https2"; do
  set -- $pair
  code=$(call GET "$1/children?x=1")
  location=$(header location)
  if [ "$code" = 301 ] && [ "$location" = "$2/children?x=1" ]; then pass "$1 redirects to $location"; else fail "$1 answered $code, location '$location'"; fi
  code=$(call GET "$2/")
  if [ "$code" = 200 ]; then pass "$2 serves the page over TLS"; else fail "$2 answered $code"; fi
  # D7-2: HSTS on localhost would force HTTPS on every other localhost port of the browser, so it stays off.
  echo "INFO $2 Strict-Transport-Security: '$(header strict-transport-security)' (off by design, D7-2)"
done

echo "== IDOR (SEC-1): $email asks for the child and alert of $other_email"
code=$(login "$email" "$password")
cookie=$(tr -d '\r' < "$tmp/headers" | grep -i '^set-cookie:' | head -1 | cut -d' ' -f2 | cut -d';' -f1)
[ "$code" = 200 ] && [ -n "$cookie" ] || { fail "login of $email answered $code"; exit 1; }
child=$(sql "SELECT c.id FROM children c JOIN parents p ON p.id = c.parent_id WHERE p.email = '$other_email' ORDER BY c.created_at LIMIT 1")
alert=$(sql "SELECT id FROM alerts WHERE child_id = '$child' ORDER BY created_at DESC LIMIT 1")
set -- "GET /api/children/$child" "GET /api/children/$child/status" "PUT /api/children/$child/monitoring"
[ -n "$alert" ] && set -- "$@" "POST /api/alerts/$alert/ack" || echo "INFO $other_email has no alert yet: the ack route is not checked"
for route in "$@"; do
  method=${route%% *} path=${route#* }
  before=$(sql "SELECT coalesce(max(id), 0) FROM audit_log")
  code=$(call "$method" "$https1$path" -H "cookie: $cookie" -H 'content-type: application/json' -d '{}')
  rows=$(sql "SELECT id || ' ' || action || ' child=' || child_id || ' ip=' || ip || ' ' || detail FROM audit_log WHERE id > $before")
  if [ "$code" = 404 ] && [ "$(echo "$rows" | grep -c "child.access_denied child=$child")" = 1 ] && [ "$(echo "$rows" | wc -l | tr -d ' ')" = 1 ]; then
    pass "$route -> 404, audit_log: $rows"
  else
    fail "$route -> $code, audit_log: '$rows'"
  fi
done

echo "== Rate limits (SEC-3), from a fresh minute window"
next_minute
for i in 1 2 3 4 5 6; do
  code=$(login "$email" "Wrong-password-$i")
  if [ "$i" -lt 6 ] && [ "$code" != 401 ]; then fail "login $i answered $code, expected 401"; fi
done
retry=$(header retry-after)
if [ "$code" = 429 ] && [ -n "$retry" ]; then pass "6th login in a minute -> 429, Retry-After: $retry"; else fail "6th login -> $code, Retry-After '$retry'"; fi
ok=0
i=0
while [ $i -lt 61 ]; do
  i=$((i + 1))
  code=$(call GET "$https1/api/auth/me" -H "cookie: $cookie")
  [ "$code" = 200 ] && ok=$((ok + 1))
done
retry=$(header retry-after)
if [ "$ok" = 60 ] && [ "$code" = 429 ] && [ -n "$retry" ]; then
  pass "account: 60 requests -> 200, the 61st -> 429, Retry-After: $retry"
else
  fail "account: $ok of the first 60 -> 200, the 61st -> $code, Retry-After '$retry'"
fi

[ "$failures" = 0 ] && echo "security check: all passed" || { echo "security check: $failures failed"; exit 1; }
