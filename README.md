# CLMS — Children's Location Monitoring System

Monorepo of the CLMS web app. Node >= 22.18 and Python 3 are required.

## Layout

| Folder | Language | Role |
| --- | --- | --- |
| `client` | TypeScript, React, Vite | Web UI |
| `server` | TypeScript, Node | HTTP and Socket.IO API |
| `worker` | TypeScript, Node | Background jobs |
| `checkers/a` | TypeScript | Independent checker A, port 3301, `node checkers/a/src/server.ts` |
| `checkers/b` | Python | Independent checker B, port 3302, `uvicorn checker_b_app:app --port 3302` from `checkers/b` |
| `checkers/c` | TypeScript | Independent checker C, port 3303, `node checkers/c/src/server.ts` |
| `gps-adapter` | TypeScript | Reads GPS data and feeds the server |
| `gps-cloud` | TypeScript | Replays the recorded GPS files in `data/exports` over HTTP, with fault modes for tests |
| `watchdog` | Python | Watches the system heartbeat |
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

The client listens on `http://localhost:${CLIENT_PORT:-8080}`. The client proxies `/api` to the server, so `/api/health` returns the server and database state. `.env` stays out of git. Compose stops with an error when `POSTGRES_PASSWORD` or `JWT_SECRET` is missing. The server stops when `JWT_SECRET` has fewer than 32 characters. Stop with `docker compose down -v`.

## GPS replay

`gps-cloud` replays each export file in `data/exports` on one clock: a row is served when its time, counted from the first row, has passed. `GPS_CLOUD_DEVICES` maps device ids to files, for example `phone-child-a=data/exports/child-a-synthetic.csv,phone-child-b=data/exports/child-b-synthetic.csv` (the default), and compose reads it from `.env`. Each file must stay inside `data/exports/`, so add a new export to that folder and rebuild the image.

With Docker running, open `http://127.0.0.1:${GPS_CLOUD_PORT:-13200}/control` to play, pause or restart the replay, set the speed (1, 2, 5 or 10) and set one fault mode (`stop`, `delay`, `http500`, `malformed`, `null`, `jump`, `wrongDevice`). The page has no login, so the port is published on 127.0.0.1 only. `GET /control/state` returns the same state as JSON. A speed above 1 also multiplies the apparent speed of the child, so a fast export can give `FIX_JUMP` at speed 5 or 10.
