# CLMS — Children's Location Monitoring System

Monorepo of the CLMS web app. Node >= 22.18 and Python 3 are required.

Start with [`docs/architecture.md`](docs/architecture.md): diagrams of the containers, the monitoring cycle, alert delivery and the data model, and a map of where each part lives.

## Layout

| Folder | Language | Role |
| --- | --- | --- |
| `client` | TypeScript, React, Vite | Web UI |
| `server` | TypeScript, Node | HTTP and Socket.IO API |
| `worker` | TypeScript, Node | Background jobs |
| `checkers/a` | TypeScript | Independent checker A, port 3301, `node checkers/a/src/server.ts` |
| `checkers/b` | Python | Independent checker B, port 3302, `uvicorn checker_b_app:app --port 3302` from `checkers/b` |
| `checkers/c` | TypeScript | Independent checker C, port 3303, `node checkers/c/src/server.ts` |
| `gps-adapter` | TypeScript | Reads GPS data for the workers |
| `gps-cloud` | TypeScript | Replays the recorded GPS files in `data/exports` over HTTP, with fault modes for tests |
| `watchdog` | Python | Restarts hung containers and raises `MONITORING_FAULT` when monitoring stops |
| `shared` | TypeScript | Code shared by `client`, `server` and `worker` |
| `scripts` | Node | Repository tooling, including the isolation check |

Checkers and the watchdog stay independent of each other, `server`, `worker` and `shared`.

## Commands

| Command | Effect |
| --- | --- |
| `npm install` | Install all workspace dependencies |
| `npm test` | Run Node tests, Python tests and the isolation check |
| `npm run lint` | Run ESLint |
| `npm run typecheck` | Run `tsc --noEmit` on all packages |
| `npm run build` | Typecheck, then build the client |
| `DATABASE_URL=... npm run db:migrate` | Apply new files in `server/db/migrations` |
| `DATABASE_URL=... npm run db:seed` | Add the demo accounts `parent.a@clms.test` and `parent.b@clms.test` (password `Clms-demo-2026`) |

`npm test` runs the database tests only when `TEST_DATABASE_URL` points to a PostgreSQL 16 server, for example `postgres://postgres:pg@localhost:55432/postgres` after `docker run -d --rm -e POSTGRES_PASSWORD=pg -p 55432:5432 postgres:16`. Each test file creates and drops its own database.

## API contract

`docs/openapi.yaml` is the web API. `docs/checker-openapi.yaml` is the checker interface. `shared/src` holds the matching TypeScript types and the Socket.IO events. `npm test` validates both files and checks the type names.

## Run with Docker

```
cp .env.example .env   # then change the placeholder secrets
docker compose up -d --build --wait --wait-timeout 120
```

Two API servers (`server-1`, `server-2`) run behind two nginx entry points (`lb-1`, `lb-2`). Each entry point serves the web page and spreads `/api` and `/socket.io` over both servers, so `/api/health` returns the state of one server and the database.

| Entry point | HTTPS | HTTP (redirects to HTTPS) |
| --- | --- | --- |
| `lb-1` | `https://localhost:${LB1_HTTPS_PORT:-18443}` | `http://localhost:${LB1_HTTP_PORT:-18080}` |
| `lb-2` | `https://localhost:${LB2_HTTPS_PORT:-18444}` | `http://localhost:${LB2_HTTP_PORT:-18081}` |

Each image build makes a self-signed certificate for `localhost` and `127.0.0.1`. It is for the demo only. Before the first use, open both HTTPS addresses in the browser and accept the certificate warning for each (Chrome: "Advanced", then "Proceed to localhost"). Without that, the page cannot move to the other entry point when its own entry point stops. Use `localhost`, not `127.0.0.1`: the session cookie belongs to one host name.

The page starts with its own entry point. When that entry point does not answer, the page moves its API calls and its live connection to the other entry point. When one server stops, nginx sends the requests to the other server.

The API allows 120 requests per minute per IP address, 60 per minute per account and 5 logins per minute per IP address. Over a limit, it answers 429 with a `Retry-After` header. The live connection allows 60 handshakes per minute per account; over it, the handshake fails with `RATE_LIMITED`. To run the server outside Docker with the Vite dev server, set `CORS_ORIGINS=http://localhost:5173`, or the server refuses the live connection.

`.env` stays out of git. Compose stops with an error when `POSTGRES_PASSWORD`, `REPLICATION_PASSWORD`, `JWT_SECRET` or `INTERNAL_TOKEN` is missing. The server stops when `JWT_SECRET` has fewer than 32 characters. Stop with `docker compose down -v`.

The 10-minute live demo (login, area, alert, signal lost, wrong checker, kill server and database leader, alert history) is in [`docs/demo.md`](docs/demo.md).

## Redundant monitoring

Two workers (`worker-1`, `worker-2`), two GPS adapters (`gps-adapter-1`, `gps-adapter-2`) and two notifiers (`notifier-1`, `notifier-2`) run at the same time. Compose gives each copy a fixed id.

- A worker monitors a child only while it holds that child's lease (15 s). The holder renews the lease every cycle (5 s). Every 1 s, each worker takes a lease that is free or expired and decides for that child at once. When a worker stops, the other worker takes its children within about 16 s. The lease token stops a late write of the old worker, so one episode gives one alert.
- `GPS_ADAPTER_URLS` lists the adapters. A worker stays on the last adapter that answered. On a network error, an error status or no answer within 700 ms, it asks the next adapter in the same cycle.
- Each notifier locks the alerts that it sends, so two notifiers never send one alert in the same round.

The `watchdog` container checks every 2 s:

| Check | Action |
| --- | --- |
| `/health` of `worker-*`, `notifier-*`, `gps-adapter-*`, `checker-a/b/c` gives no healthy answer for more than 15 s | Restart that container. A paused container is unpaused first. When no worker is healthy, first send `MONITORING_FAULT` with reason `NO_DECISION` for each child with monitoring on. While the database does not answer, the watchdog restarts no worker and no notifier. |
| A child with monitoring on has no decision for more than 20 s (lease 15 s + cycle 5 s) | `MONITORING_FAULT` with reason `NO_DECISION` |
| For 10 s, the child gets decisions and `gps-cloud` has a fix newer than 15 s, but the newest stored fix of the child is older than 60 s (when a signal comes back, the worker stores the new fix within one cycle) | `MONITORING_FAULT` with reason `GPS_PATH`, and restart both adapters |
| An alert stays `PENDING` for more than 30 s | Log a delivery fault and restart one notifier, once per alert: an unhealthy one, else `notifier-1` and `notifier-2` in turn. Alerts that are `PENDING` when the watchdog starts do not count. |

The watchdog sends one fault per episode. It restarts a container at most once per 30 s, never a container in the `created` state, and only a container with the label `clms.watchdog=restart` in its own compose project. It sends the fault to `notifier-1`, else `notifier-2`, with `INTERNAL_TOKEN`. It publishes no port. It reads the Docker socket, which gives full control of Docker on the host: use it on a demo machine only.

## Database cluster

PostgreSQL 16 runs on three Patroni nodes (`db-1`, `db-2`, `db-3`) with one `etcd` that elects the leader. The HAProxy service `db` sends port 5432 to the current leader, so every client uses `@db:5432`. No database part has a host port.

- A commit waits for the leader and at least one of the two replicas (quorum mode). A replica that becomes leader holds every commit that the API acknowledged.
- The worker and the notifier wait at most 400 ms for a replica. Without an answer, the commit stays on the leader alone. If the leader stops at that moment, that decision or alert update is lost, and the next cycle (5 s) writes it again.
- When the leader stops, Patroni promotes a replica in about 20 to 30 s. HAProxy closes the old connections, and the clients connect again.
- When both replicas stop, a write through the API answers 503 `DEGRADED` after 2 s. The database may still hold that change, so the message says to reload. Reads continue. Each worker and each notifier ends its own commit's wait at once, so monitoring and alerts continue. Each API server ends the wait of its own commit after 2.1 s, just after its 503, so the commit does not keep its row locks, also while no worker runs. A decision for that child can still fail for one cycle.
- A replica that hangs (paused, cut off) stops counting after 5 s (`wal_sender_timeout`).
- When a stopped node starts again, it joins as a replica.
- When `etcd` stops, the leader keeps writing while it reaches both replicas.
- `migrate` and every database client start only after `db` is healthy: a `SELECT 1` on `clms` through HAProxy answers.
- Limits: one `etcd` and one HAProxy. Docker restarts HAProxy in about 1 s. The rate limit counters restart from zero after a failover.

Show the cluster state: `docker compose exec db-1 patronictl -c /etc/clms-db/patroni.yml list`.

## Backup and restore

The scripts use `docker compose` and need `db` running. For another stack, set `COMPOSE_PROJECT_NAME` and `COMPOSE_ENV_FILES` first.

| Command | Effect |
| --- | --- |
| `scripts/db-backup.sh` | Writes `backups/clms-<UTC time>.dump` (`pg_dump -Fc` of `clms`). `backups/` stays out of git. |
| `scripts/db-restore.sh <file> [database]` | Creates the database (default `clms`) when it is missing and restores the file. Refuses a database that has a table. Prints the row count per table. |
| `scripts/restart-drill.sh` | Turn monitoring on first. Times `docker compose down`, `up -d --wait` and the first INSIDE or OUTSIDE decision after the restart. Fails over 300 s. |

To recover from a lost database:

1. `docker compose down -v`
2. `docker compose up -d --wait db` (Patroni creates an empty `clms`)
3. `scripts/db-restore.sh backups/<file>.dump`
4. `docker compose up -d --wait` (migrate and seed find nothing to do)

## GPS replay

`gps-cloud` replays each export file in `data/exports` on one clock: a row is served when its time, counted from the first row, has passed. `GPS_CLOUD_DEVICES` maps device ids to files, for example `phone-child-a=data/exports/child-a-synthetic.csv,phone-child-b=data/exports/child-b-synthetic.csv` (the default), and compose reads it from `.env`. Each file must stay inside `data/exports/`, so add a new export to that folder and rebuild the image.

With Docker running, open `http://127.0.0.1:${GPS_CLOUD_PORT:-13200}/control` to play, pause or restart the replay, set the speed (1, 2, 5 or 10) and set one fault mode (`stop`, `delay`, `http500`, `malformed`, `null`, `jump`, `wrongDevice`). The page has no login, so the port is published on 127.0.0.1 only. `GET /control/state` returns the same state as JSON. A speed above 1 also multiplies the apparent speed of the child, so a fast export can give `FIX_JUMP` at speed 5 or 10.

## Evidence

| Command | Effect |
| --- | --- |
| `node scripts/evidence/make-dataset.ts` | Writes `data/eval/checker-dataset.json`: 1200 seeded samples (clear ≥ 5 m, near 0.5–2 m, band 0.01–0.5 m, boundary ≤ 0.01 m from the boundary). Each label comes from how the point was built. |
| `node scripts/evidence/eval-checkers.ts [file]` | Accuracy of checkers A, B, C and of the voter on the dataset. Exits 1 when a checker is wrong outside the band or the voter is below 99.9 %. Checker B runs on `${PYTHON:-python3}`. `npm test` runs it too. |
| `node scripts/failsafe-review.mjs [file]` | Checks that `docs/failsafe-review.md` has a matching row for every `catch`, `except`, timeout and reject branch of `worker/src`, `gps-adapter/src` and `checkers/*`. `npm test` runs it. |
| `scripts/evidence/security-check.sh` | On a running stack: http redirects to https and both entry points serve TLS; another parent's child answers 404 and writes one `audit_log` row; the 6th login and the 61st account request in a minute answer 429 with `Retry-After`. Another stack: set `COMPOSE_PROJECT_NAME`, `COMPOSE_ENV_FILES` and the `LB*_PORT` values. Takes up to 1.5 min. |

### Live runs

The scripts in `scripts/evidence` run against a running stack that also has the devices of `scripts/evidence/evidence.env` (it sets `GPS_CLOUD_DEVICES` and overrides the value of `.env`):

```
export COMPOSE_PROJECT_NAME=clms COMPOSE_ENV_FILES=.env,scripts/evidence/evidence.env
docker compose up -d --build --wait --wait-timeout 300
```

| Command | Effect |
| --- | --- |
| `node scripts/evidence/fault-injection.mjs <out> [all \| 1,3,9]` | Runs the 9 fault scenarios of Q7e on the child `FI child` (device `fi-01`). Prints one `PASS` or `FAIL` line with timings per scenario. Writes `<out>/<nn>-<name>.txt` and `<out>/summary.txt`. Takes about 6 min. |
| `node scripts/evidence/latency.mjs <out> [--minutes 30] [--children 20]` | Monitors the children `Latency 01` to `Latency 20` (devices `lat-01` to `lat-20`), which cross their area boundary every few minutes. Reports `decisions.latency_ms` p50, p95 and max against 1 s, and the time from alert commit to delivery. Writes `<out>/latency.txt`. |
| `node scripts/evidence/signal-lost.mjs <out> [--devices gap-1,gap-2] [--minutes n]` | Replays the exports with signal gaps (devices `gap-1` to `gap-5`, 55 gaps in 34 min). Times each `SIGNAL_LOST` from the last fix before the gap to its delivery, limit 65 s. A full run needs at least 50 trials (AC 8); a run with `--devices` or `--minutes` says `partial run`. Writes `<out>/signal-lost.txt`. |

- Each script logs in as `parent.b@clms.test` (set `EVIDENCE_EMAIL` and `EVIDENCE_PASSWORD` for another account) and stays under 60 requests per minute. A small Socket.IO client stands in for the open page and acknowledges each alert. Keep no other page of that account open: fault scenarios 7 and 8 need the alert to stay `PENDING` while the probe is closed, and they fail with a message when another page delivers it. Use `parent.a@clms.test` in the browser for screenshots.
- When a step fails, each script still restores what it changed (killed containers, the checker-a override, the replica network and pause, the GPS fault mode, the area) and turns monitoring off for its own children.
- Each script restarts the GPS replay, so run one script at a time.
- `data/exports/phone-real.csv` is a real Arduino Cloud export: an iPhone with Arduino IoT Remote (Phone as Device), 13 min, one row per second, one signal loss of 208 s. `phone-real-gaps.csv` plays it 3 times (forward, reversed, forward) and adds 2 gaps of 70-150 s per lap, 9 gaps in 50 min. Run `signal-lost.mjs <out> --devices real-2`. `docs/arduino-export.md` tells how to record and export a new file.
- To time a real export, add `<device>=data/exports/<file>.csv` to `GPS_CLOUD_DEVICES`, rebuild, link the device to no child, and run `signal-lost.mjs <out> --devices <device>`.
