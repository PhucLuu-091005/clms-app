# CLMS — Children's Location Monitoring System

Monorepo of the CLMS web app. Node >= 22.18 and Python 3 are required.

## Layout

| Folder | Language | Role |
| --- | --- | --- |
| `client` | TypeScript, React, Vite | Web UI |
| `server` | TypeScript, Node | HTTP and Socket.IO API |
| `worker` | TypeScript, Node | Background jobs |
| `checkers/a` | TypeScript | Independent checker A |
| `checkers/b` | Python | Independent checker B |
| `checkers/c` | TypeScript | Independent checker C |
| `gps-adapter` | TypeScript | Reads GPS data and feeds the server |
| `gps-cloud` | TypeScript | Replays the recorded GPS file over HTTP |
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
