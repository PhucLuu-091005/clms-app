import pg from "pg";
import { migrate, seed } from "../../server/src/db/migrate.ts";
import { freshDatabase } from "../../server/src/db/test-db.ts";

export { testDatabaseUrl } from "../../server/src/db/test-db.ts";

// Seeded Child A and its device.
export const CHILD = "00000000-0000-4000-8000-0000000000a2";
export const DEVICE = "phone-child-a";
export const CENTRE = { lat: 10.7721, lon: 106.6602 };

export async function workerDb() {
  const db = await freshDatabase();
  await migrate(db.client);
  await seed(db.client);
  const pool = new pg.Pool({ connectionString: db.url });
  return {
    pool,
    url: db.url,
    close: async () => {
      await pool.end();
      await db.drop();
    },
  };
}

// D4-9: before CM-62 monitoring is switched on with SQL.
export async function openMonitoring(pool: pg.Pool): Promise<{ sessionId: string; areaId: string }> {
  await pool.query("TRUNCATE alerts, checker_faults, decisions, location_fixes, worker_leases, monitoring_sessions, areas, heartbeats");
  const area = await pool.query(
    "INSERT INTO areas (child_id, version, kind, center_lat, center_lon, radius_m) VALUES ($1, 1, 'circle', $2, $3, 50) RETURNING id",
    [CHILD, CENTRE.lat, CENTRE.lon],
  );
  const session = await pool.query("INSERT INTO monitoring_sessions (child_id) VALUES ($1) RETURNING id", [CHILD]);
  return { sessionId: session.rows[0].id, areaId: area.rows[0].id };
}

export const count = async (pool: pg.Pool, sql: string, params: unknown[] = []) =>
  Number((await pool.query(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0].n);
