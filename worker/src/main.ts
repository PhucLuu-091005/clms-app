import http from "node:http";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createAreaCheck } from "./area-check.ts";
import { startLoop } from "./loop.ts";
import { adapterFetch, createMonitor, CYCLE_MS } from "./monitor.ts";

// CM-54 §2: a component silent for longer than this is a fault.
export const HEALTH_MAX_AGE_MS = 15_000;

export function databasePool(applicationName: "clms-worker" | "clms-notifier"): pg.Pool {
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

// D8-5: with both replicas down a commit waits for ever, and statement_timeout cannot end that wait (Postgres stops
// the statement timer before it commits); the waiting backend also keeps its row locks. A cancel ends the wait and
// the commit stays on the primary. Worker and notifier: after 1 s, so the commit returns before query_timeout and
// the child stays monitored. API: after 2.5 s, when its client already answered 503 (D8-4), to free the locks.
const RELEASE_SYNC_WAITS = `
  SELECT count(pg_cancel_backend(pid)) FROM pg_stat_activity
  WHERE wait_event = 'SyncRep' AND application_name IN ('clms-worker', 'clms-notifier', 'clms-api')
    AND clock_timestamp() - query_start > CASE application_name WHEN 'clms-api' THEN interval '2500 ms' ELSE interval '1 s' END`;

// The main loop already reports a database that does not answer, so a failed run here stays silent.
export const startSyncRelease = (pool: pg.Pool) => startLoop(() => pool.query(RELEASE_SYNC_WAITS).then(() => {}, () => {}), 250);

export const healthy = (loop: { lastOk(): number }) => Date.now() - loop.lastOk() <= HEALTH_MAX_AGE_MS;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pool = databasePool("clms-worker");
  const syncRelease = startSyncRelease(pool);
  const workerId = process.env.WORKER_ID ?? hostname();
  const areaCheck = createAreaCheck({
    // Only probe events reach here; a check's own events are stored with its decision.
    record: (e) =>
      pool.query("INSERT INTO checker_faults (checker, kind, detail) VALUES ($1, $2, $3)", [e.checker, e.kind, e.detail]),
  });
  const fetchFix = adapterFetch(process.env.GPS_ADAPTER_URL ?? "http://gps-adapter:3100");
  const loop = startLoop(createMonitor({ pool, workerId, areaCheck, fetchFix }).tick, CYCLE_MS);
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
    await Promise.all([loop.stop(), syncRelease.stop()]);
    await pool.end();
  });
  console.log(`worker ${workerId} running`);
}
