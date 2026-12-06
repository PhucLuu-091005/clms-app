import type pg from "pg";
import { startLoop } from "./loop.ts";

// D8-5: with both replicas down a commit waits for ever, and statement_timeout cannot end that wait (Postgres stops
// the statement timer before it commits). The waiting backend keeps its row locks, and a transaction that notifies
// keeps Postgres's single notify lock. A cancel ends the wait and the commit stays on the primary alone.
// Worker and notifier: at once when no replica streams, else after 400 ms, so a second notifying commit waits less
// than lock_timeout (1 s) and the other child's decision still lands. Such a commit has no majority: a leader loss at
// that moment loses it, and the next cycle writes it again. API: after 2.1 s, just after its 503 (D8-4), only to free
// its locks, so API commits that answer 200 always have a majority.
const RELEASE_SYNC_WAITS = `
  SELECT count(pg_cancel_backend(pid)) FROM pg_stat_activity
  WHERE wait_event = 'SyncRep' AND application_name = $1 AND CASE
    WHEN application_name LIKE 'clms-api-%' THEN clock_timestamp() - query_start > interval '2100 ms'
    ELSE clock_timestamp() - query_start > interval '400 ms' OR NOT EXISTS (SELECT 1 FROM pg_stat_replication WHERE state = 'streaming')
  END`;

// D9-4: each process cancels only its own application_name, so two processes never cancel one backend twice (a second
// cancel could hit that backend's next statement), and API waits end also while every worker is down.
// The main loop already reports a database that does not answer.
export const startSyncRelease = (pool: pg.Pool, applicationName: string) =>
  startLoop(() => pool.query(RELEASE_SYNC_WAITS, [applicationName]).then(() => {}, () => {}), 100);
