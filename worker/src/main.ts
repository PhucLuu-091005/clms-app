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
// the statement timer before it commits). The waiting backend keeps its row locks, and a transaction that notifies
// keeps Postgres's single notify lock. A cancel ends the wait and the commit stays on the primary alone.
// Worker and notifier: at once when no replica streams, else after 400 ms, so a second notifying commit waits less
// than lock_timeout (1 s) and the other child's decision still lands. Such a commit has no majority: a leader loss at
// that moment loses it, and the next cycle writes it again. API: after 2.1 s, just after its 503 (D8-4), only to free
// its locks, so API commits that answer 200 always have a majority.
const RELEASE_SYNC_WAITS = `
  SELECT count(pg_cancel_backend(pid)) FROM pg_stat_activity
  WHERE wait_event = 'SyncRep' AND application_name = ANY($1) AND CASE application_name
    WHEN 'clms-api' THEN clock_timestamp() - query_start > interval '2100 ms'
    ELSE clock_timestamp() - query_start > interval '400 ms' OR NOT EXISTS (SELECT 1 FROM pg_stat_replication WHERE state = 'streaming')
  END`;

// Each process cancels only the names it is given, so two processes never cancel one backend twice: a second cancel
// could hit that backend's next statement. The main loop already reports a database that does not answer.
export const startSyncRelease = (pool: pg.Pool, names: string[]) =>
  startLoop(() => pool.query(RELEASE_SYNC_WAITS, [names]).then(() => {}, () => {}), 100);

export const healthy = (loop: { lastOk(): number }) => Date.now() - loop.lastOk() <= HEALTH_MAX_AGE_MS;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pool = databasePool("clms-worker");
  const syncRelease = startSyncRelease(pool, ["clms-worker", "clms-api"]);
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
