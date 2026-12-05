import http from "node:http";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createAreaCheck } from "./area-check.ts";
import { startLoop } from "./loop.ts";
import { adapterFetch, createMonitor, CYCLE_MS } from "./monitor.ts";
import { startSyncRelease } from "./sync-release.ts";

// CM-54 §2: a component silent for longer than this is a fault.
export const HEALTH_MAX_AGE_MS = 15_000;
// D9-1: a lease (15 s) freed by a dead worker is taken within 1 s, not at the next 5 s tick.
const PROBE_MS = 1000;

export function databasePool(applicationName: string): pg.Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("DATABASE_URL is required");
    process.exit(2);
  }
  // The server-side limits end a lock wait in Postgres itself, so a timed-out transaction does not keep its row locks;
  // query_timeout still covers a database that stops answering.
  const pool = new pg.Pool({
    connectionString,
    application_name: applicationName,
    connectionTimeoutMillis: 2000,
    query_timeout: 2000,
    options: "-c statement_timeout=1500 -c lock_timeout=1000",
  });
  // An idle client lost on a DB restart emits 'error'; unhandled, it would kill the process.
  pool.on("error", (err) => console.error("pg pool error:", err.message));
  return pool;
}

export const healthy = (loop: { lastOk(): number }) => Date.now() - loop.lastOk() <= HEALTH_MAX_AGE_MS;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const workerId = process.env.WORKER_ID ?? hostname();
  const pool = databasePool(`clms-worker-${workerId}`);
  const syncRelease = startSyncRelease(pool, `clms-worker-${workerId}`);
  const areaCheck = createAreaCheck({
    // Only probe events reach here; a check's own events are stored with its decision.
    record: (e) =>
      pool.query("INSERT INTO checker_faults (checker, kind, detail) VALUES ($1, $2, $3)", [e.checker, e.kind, e.detail]),
  });
  const fetchFix = adapterFetch((process.env.GPS_ADAPTER_URLS ?? "http://gps-adapter-1:3100,http://gps-adapter-2:3100").split(","));
  const monitor = createMonitor({ pool, workerId, areaCheck, fetchFix });
  const loop = startLoop(monitor.tick, CYCLE_MS);
  const probe = startLoop(monitor.probe, PROBE_MS);
  const health = http
    .createServer((req, res) => {
      if (req.url !== "/health") return res.writeHead(404).end();
      const ok = healthy(loop);
      res.writeHead(ok ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ status: ok ? "ok" : "error" }));
    })
    .listen(Number(process.env.PORT ?? 3500));
  // PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
  process.on("SIGTERM", async () => {
    health.close();
    await Promise.all([loop.stop(), probe.stop(), syncRelease.stop()]);
    await pool.end();
  });
  console.log(`worker ${workerId} running`);
}
