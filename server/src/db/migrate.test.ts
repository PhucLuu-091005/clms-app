import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.js";
import { freshDatabase, testDatabaseUrl } from "./test-db.js";

const TABLES = [
  "alerts", "areas", "audit_log", "checker_faults", "children", "decisions", "devices",
  "heartbeats", "location_fixes", "monitoring_sessions", "parents", "rate_limits", "schema_migrations", "worker_leases",
];

describe.skipIf(!testDatabaseUrl)("migrate", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let client: pg.Client;

  beforeAll(async () => {
    db = await freshDatabase();
    client = db.client;
  });
  afterAll(() => db.drop());

  it("creates every table on an empty database", async () => {
    expect(await migrate(client)).toEqual(["001_init.sql", "002_rate_limits.sql", "003_rate_limits_unlogged.sql"]);
    const { rows } = await client.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    expect(rows.map((r) => r.tablename)).toEqual(TABLES);
  });

  it("applies nothing on a second run", async () => {
    expect(await migrate(client)).toEqual([]);
    const { rows } = await client.query("SELECT version FROM schema_migrations ORDER BY version");
    expect(rows).toEqual([{ version: "001_init.sql" }, { version: "002_rate_limits.sql" }, { version: "003_rate_limits_unlogged.sql" }]);
  });

  // D8-6: an unlogged write makes no WAL, so the rate limiter never waits for a replica; its counters may reset on a failover.
  it("gives every table a primary key and keeps all tables but rate_limits logged for replication", async () => {
    const { rows } = await client.query(`
      SELECT c.relname, c.relpersistence,
             EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p') AS has_pk
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'`);
    expect(rows).toHaveLength(TABLES.length);
    for (const row of rows) {
      expect(row, row.relname).toMatchObject({ relpersistence: row.relname === "rate_limits" ? "u" : "p", has_pk: true });
    }
  });

  it("rolls back a failing migration file as a whole", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clms-migrations-"));
    try {
      await writeFile(join(dir, "001_bad.sql"), "CREATE TABLE half_done (id int PRIMARY KEY); SELECT 1/0;");
      await expect(migrate(client, dir)).rejects.toThrow(/division by zero/);
      const { rows } = await client.query("SELECT to_regclass('half_done') AS t, (SELECT count(*)::int FROM schema_migrations WHERE version = '001_bad.sql') AS n");
      expect(rows[0]).toEqual({ t: null, n: 0 });
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
