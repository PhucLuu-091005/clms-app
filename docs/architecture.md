# Architecture

CLMS (Children's Location Monitoring System) shows a parent where a child is and raises an alert when the child leaves a safe area or the phone stops sending positions. This file is the map of the repository. Read it first, then the file that the table below names for your task.

## Read order

| Need | File |
| --- | --- |
| Build, test, run, ports, redundancy, database cluster, backup | [`README.md`](../README.md) |
| Branch, test-first and review rules | [`CONTRIBUTING.md`](../CONTRIBUTING.md) |
| Web API and its types | [`openapi.yaml`](openapi.yaml), `shared/src/api.ts`, `shared/src/events.ts` |
| Checker interface and geometry rules | [`checker-spec.md`](checker-spec.md), [`checker-openapi.yaml`](checker-openapi.yaml), `shared/src/checker.ts` |
| Every error branch of the decision path and why it is safe | [`failsafe-review.md`](failsafe-review.md) |
| GPS export format and the real phone trace | [`arduino-export.md`](arduino-export.md) |
| 10-minute live demo | [`demo.md`](demo.md) |

## Safety rule

The system never shows INSIDE without proof. Every missing, old, invalid or disputed input gives UNKNOWN, and UNKNOWN never counts as INSIDE. The code comments name this rule `SAF-1`.

## System

```mermaid
flowchart LR
  subgraph Browser
    UI[client<br/>React + Leaflet]
  end
  subgraph Entry[2 entry points]
    LB1[lb-1 nginx<br/>:18443]
    LB2[lb-2 nginx<br/>:18444]
  end
  subgraph API[2 API servers]
    S1[server-1]
    S2[server-2]
  end
  subgraph DB[PostgreSQL cluster]
    HA[db<br/>HAProxy :5432]
    P1[(db-1)]
    P2[(db-2)]
    P3[(db-3)]
    ETCD[etcd]
  end
  subgraph Monitor[Monitoring]
    W1[worker-1]
    W2[worker-2]
    N1[notifier-1]
    N2[notifier-2]
  end
  subgraph Check[3 diverse checkers]
    CA[checker-a<br/>TypeScript]
    CB[checker-b<br/>Python]
    CC[checker-c<br/>Turf.js]
  end
  subgraph GPS[GPS path]
    GA1[gps-adapter-1]
    GA2[gps-adapter-2]
    GC[gps-cloud<br/>:13200]
    EX[/data/exports/*.csv/]
  end
  WD[watchdog<br/>Python]

  UI -- HTTPS + Socket.IO --> LB1 & LB2
  LB1 & LB2 --> S1 & S2
  S1 & S2 --> HA
  HA --> P1 & P2 & P3
  P1 & P2 & P3 -. leader election .- ETCD
  W1 & W2 --> HA
  W1 & W2 --> GA1 & GA2
  GA1 & GA2 --> GC
  EX --> GC
  W1 & W2 --> CA & CB & CC
  N1 & N2 --> HA
  WD -- "health, restart, MONITORING_FAULT" --> Monitor
  WD -- health, restart --> Check & GPS
```

- The browser talks only to an entry point. When its own entry point does not answer, `client/src/api.ts` moves to the other one.
- The servers, workers and notifiers do not call each other. They share state through the database, and PostgreSQL `LISTEN`/`NOTIFY` carries the push signals (see [Alert delivery](#alert-delivery)).
- The checkers and the watchdog import no other package of the repository. `scripts/check-isolation.mjs` enforces this in `npm test`.
- `gps-cloud` stands in for Arduino Cloud: it replays exported phone positions over HTTP and can inject faults (`/control`).

## Containers

`docker-compose.yml` defines every container. One root `Dockerfile` builds all Node services; `checkers/b`, `watchdog`, `db` and `client` have their own.

| Container | Code | Role |
| --- | --- | --- |
| `lb-1`, `lb-2` | `client/` (build), `client/nginx.conf.template` | Serve the page over HTTPS, redirect HTTP, spread `/api` and `/socket.io` over both servers |
| `server-1`, `server-2` | `server/src/index.ts` | REST API, login sessions, Socket.IO push, rate limits |
| `migrate` | `server/src/db/migrate.ts` | Apply `server/db/migrations/*.sql`, then `server/db/seed.sql`, once per start |
| `worker-1`, `worker-2` | `worker/src/main.ts` | Monitoring cycle for each watched child (lease, GPS, checkers, voter, decision) |
| `notifier-1`, `notifier-2` | `worker/src/notifier-main.ts` | Send pending alerts to the servers until the page confirms them |
| `checker-a`, `-b`, `-c` | `checkers/a`, `checkers/b`, `checkers/c` | Answer INSIDE, OUTSIDE or UNKNOWN for one point and one area |
| `gps-adapter-1`, `-2` | `gps-adapter/src` | Read one position from `gps-cloud` with timeout, retry and circuit breaker |
| `gps-cloud` | `gps-cloud/src` | Replay `data/exports/*.csv`; fault modes for tests |
| `db`, `db-1..3`, `etcd` | `db/` | HAProxy to the Patroni leader; 3 PostgreSQL 16 nodes; leader election |
| `watchdog` | `watchdog/watch.py` | Restart hung containers; raise `MONITORING_FAULT` when monitoring stops |

## Monitoring cycle

Each worker runs one cycle every 5 s for each child whose lease it holds (`worker/src/monitor.ts`). Every 1 s it also takes free leases and runs due Signal Lost checks at once.

```mermaid
sequenceDiagram
  participant W as worker (monitor.ts)
  participant DB as database
  participant GA as gps-adapter 1 / 2
  participant C as checkers A, B, C
  participant S as server
  W->>DB: take or renew lease (worker_leases, 15 s, token)
  W->>GA: GET fix (700 ms, then next adapter)
  GA-->>W: fix or error status
  W->>W: validate fix (fix-validation.ts): null, range, device, age > 60 s, future, jump > 55 m/s
  alt fix rejected
    W->>W: UNKNOWN with reason FIX_* or GPS_*
  else fix valid
    W->>C: same point + area to each checker (splitter.ts, timeout)
    C-->>W: 3 votes
    W->>W: voter.ts: 2 of 3 agree, counted by 2 different channels
    W->>W: fault-manager.ts: 3 consecutive faults isolate a checker, probe after 30 s
  end
  W->>DB: one transaction (outbox.ts): fix, decision, alert episode, pg_notify child_status
  Note over W,DB: the lease token rejects a late write of an old lease holder
  DB-->>S: NOTIFY child_status
  S-->>S: push child:status to the parent's sockets
```

| File | Job |
| --- | --- |
| `worker/src/loop.ts` | Fixed-rate tick that never overlaps |
| `worker/src/fix-validation.ts` | Reject bad fixes before any check |
| `worker/src/splitter.ts` | Send one request to each checker in parallel, with a timeout |
| `worker/src/voter.ts` | 2-out-of-3 vote; two independent channels must agree, else UNKNOWN + `MONITORING_FAULT` |
| `worker/src/fault-manager.ts` | Count checker faults, isolate and readmit checkers, log `checker_faults` |
| `worker/src/area-check.ts` | Glue: splitter + fault manager + voter |
| `worker/src/outbox.ts` | Write the decision and open or close alert episodes in one transaction |
| `worker/src/sync-release.ts` | End a commit wait when no replica confirms in time |

## Alerts

An alert is one episode: one row per monitoring session and type while it is open (`alerts_one_open_episode`). The worker opens and closes episodes; the notifier delivers them.

| Type | Opens when | Closes when |
| --- | --- | --- |
| `OUT_OF_AREA` | A decision is OUTSIDE | A decision is INSIDE |
| `SIGNAL_LOST` | Monitoring is on and the last valid fix (or the start of monitoring) is older than 60 s | A valid fix comes back |
| `MONITORING_FAULT` | Voter fault, cycle exception, or the watchdog (no decision for 20 s, GPS path broken) | A decision is INSIDE or OUTSIDE |

Alerts exist only while monitoring is on. Monitoring off cancels a pending alert.

```mermaid
stateDiagram-v2
  [*] --> PENDING: worker writes the alert
  PENDING --> DELIVERED: page calls delivered()
  PENDING --> CANCELLED: monitoring turned off
  DELIVERED --> ACKED: parent presses Tôi đã biết
  PENDING --> ACKED: ack before delivery
  ACKED --> [*]
  CANCELLED --> [*]
```

### Alert delivery

```mermaid
sequenceDiagram
  participant N as notifier 1 / 2
  participant DB as database
  participant S as server 1 / 2
  participant P as page
  N->>DB: claim due PENDING alerts (FOR UPDATE SKIP LOCKED), pg_notify alert_push
  DB-->>S: NOTIFY alert_push (every server)
  S->>P: alert:new (with ack callback), to each socket of the parent
  P-->>S: delivered()
  S->>DB: status DELIVERED, delivered_at
  S->>P: alert:updated
  Note over N: no confirmation: resend with backoff up to 5 s, for ever
  P->>S: POST /api/alerts/{id}/ack
  S->>DB: status ACKED
```

The page reloads its state on every reconnect, so a lost `NOTIFY` does no harm. `server/src/realtime.ts` relays its own events to the other server through the `realtime` channel.

## Data model

```mermaid
erDiagram
  parents ||--o{ children : has
  children ||--o| devices : "linked phone"
  children ||--o{ areas : "versions, one active"
  children ||--o{ monitoring_sessions : "one open"
  children ||--o{ location_fixes : stores
  children ||--o| worker_leases : "owned by"
  monitoring_sessions ||--o{ decisions : groups
  monitoring_sessions ||--o{ alerts : scopes
  decisions ||--o{ alerts : opens
  decisions ||--o{ checker_faults : logs
  areas ||--o{ decisions : "checked against"
  location_fixes ||--o{ decisions : "input of"
  parents ||--o{ audit_log : "denied requests"
```

| Table | Content |
| --- | --- |
| `parents` | Account, bcrypt hash |
| `children`, `devices` | A child and its phone id (`external_id` = device id in `gps-cloud`) |
| `areas` | Circle (`center_lat/lon`, `radius_m`) or quad (`quad_lat[4]`, `quad_lon[4]`); a save makes a new version |
| `monitoring_sessions` | One row per on/off period; `stopped_at IS NULL` = monitoring on |
| `location_fixes` | Valid fixes; `recorded_at` (phone time) and `received_at` |
| `decisions` | Result, 3 votes, reason, latency, lease token |
| `alerts` | Episode and delivery state (see above) |
| `checker_faults`, `heartbeats` | Fault log; liveness of workers and notifiers for the watchdog |
| `worker_leases` | Which worker owns which child, until when, with which token |
| `audit_log`, `rate_limits` | Denied access to another parent's child; request counters (unlogged) |

Migrations are plain SQL in `server/db/migrations`, applied in name order. Add a new file; never edit an applied one.

## Code map

| Package | Key files |
| --- | --- |
| `client/src` | `api.ts` (fetch + entry point failover), `auth.tsx` (session, outage screen with retry), `pages/Dashboard.tsx` (socket events, children list), `components/ChildPanel.tsx`, `AreaMap.tsx` (Leaflet, legend, jump to child), `AreaEditor.tsx`, `AlertBanner.tsx` (alert sound, ack), `dashboard.ts` (Vietnamese labels) |
| `server/src` | `index.ts` (app and routes), `auth.ts`, `ownership.ts` (every child route checks the owner), `children.ts`, `areas.ts` + `geometry.ts` (area rules shared with the checker spec), `monitoring.ts`, `status.ts`, `alerts.ts`, `alert-push.ts`, `realtime.ts`, `rate-limit.ts` |
| `worker/src` | `main.ts` (worker process), `monitor.ts`, the cycle files above, `notifier.ts` + `notifier-main.ts` (notifier process and the internal endpoint for the watchdog) |
| `shared/src` | Types for the API (`api.ts`), the checker interface (`checker.ts`) and Socket.IO events (`events.ts`) |
| `checkers/*` | `geo.ts` / `checker_b.py` (geometry), `server.ts` / `checker_b_app.py` (HTTP) |
| `gps-adapter/src` | `client.ts` (400 ms, 1 retry), `breaker.ts` (circuit breaker), `server.ts` |
| `gps-cloud/src` | `replay.ts` (CSV parser, replay clock), `server.ts` (devices, fault modes), `control.html` |
| `scripts` | `check-isolation.mjs`, `failsafe-review.mjs` (checks `docs/failsafe-review.md`), backup and restore, `evidence/` (live test scripts) |

## Tests and CI

- Each package keeps its tests next to the code: `*.test.ts` (Vitest), `test_*.py` (unittest).
- Database tests run only with `TEST_DATABASE_URL`; each test file creates its own database.
- `npm test` also runs the isolation check, the failsafe review check, the API contract check and the checker evaluation on `data/eval/checker-dataset.json`.
- CI (`.github/workflows`) runs `npm ci`, `npm run lint`, `npm run typecheck`, `npm test` and `npm run build` on every pull request.
- `scripts/evidence/*` run against a live stack: fault injection, latency, Signal Lost, security. See README, section "Evidence".

## Where to change what

| Change | Files |
| --- | --- |
| A new API route | `docs/openapi.yaml`, `shared/src/api.ts`, a route file in `server/src`, a test next to it |
| A rule for a valid fix | `worker/src/fix-validation.ts`, then a row in `docs/failsafe-review.md` for each new reject branch |
| Area geometry | `docs/checker-spec.md` first, then all three checkers and `server/src/geometry.ts` |
| A new alert type | Migration (type check), `worker/src/outbox.ts`, `client/src/dashboard.ts` labels |
| A new GPS file | `data/exports/`, `GPS_CLOUD_DEVICES` (see `arduino-export.md`) |
| UI text or layout | `client/src/components`, `client/src/styles.css` (system font, no external assets: the page CSP allows only its own origin) |

## Codes in comments

| Code | Meaning |
| --- | --- |
| `CM-<n>` | Jira story that added the code |
| `CM-54 §2` | The catalogue of limits (timeouts, ages, rates) |
| `SAF-*`, `FT-*`, `DP-*`, `F-*`, `SEC-*` | Requirement ids of the course report: safety, fault tolerance, design principle, function, security |
| `D-<n>`, `D<b>-<n>` | A design decision: project-wide, or made in batch `b` |
