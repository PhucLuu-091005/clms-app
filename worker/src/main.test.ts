import { afterEach, describe, expect, it } from "vitest";
import { databasePool } from "./main.ts";
import { testDatabaseUrl } from "./test-db.ts";

// D8-5: with both replicas down a COMMIT waits for ever; the server-side cancel (before query_timeout) lets it
// commit on the primary alone, so decisions and alerts keep flowing.
describe.skipIf(!testDatabaseUrl)("databasePool", () => {
  const saved = process.env.DATABASE_URL;
  afterEach(() => {
    process.env.DATABASE_URL = saved;
  });

  it("ends a statement in Postgres after 1.5 s and a lock wait after 1 s, before the client gives up at 2 s", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    const pool = databasePool();
    try {
      const { rows } = await pool.query("SELECT current_setting('statement_timeout') AS st, current_setting('lock_timeout') AS lt");
      expect(rows[0]).toEqual({ st: "1500ms", lt: "1s" });
      expect(pool.options).toMatchObject({ query_timeout: 2000, connectionTimeoutMillis: 2000 });
    } finally {
      await pool.end();
    }
  });
});
