# CLMS — Children's Location Monitoring System

Monorepo of the CLMS web app. Node >= 22 and Python 3 are required.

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
