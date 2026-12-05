import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { databasePool, startSyncRelease } from "./main.ts";
import { testDatabaseUrl } from "./test-db.ts";

const saved = process.env.DATABASE_URL;
afterEach(() => {
  process.env.DATABASE_URL = saved;
});

describe.skipIf(!testDatabaseUrl)("databasePool", () => {
  it("names itself and ends a statement after 1.5 s and a lock wait after 1 s, before the client gives up at 2 s", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    const pool = databasePool("clms-notifier");
    try {
      const { rows } = await pool.query(
        "SELECT current_setting('statement_timeout') AS st, current_setting('lock_timeout') AS lt, current_setting('application_name') AS app",
      );
      expect(rows[0]).toEqual({ st: "1500ms", lt: "1s", app: "clms-notifier" });
      expect(pool.options).toMatchObject({ query_timeout: 2000, connectionTimeoutMillis: 2000 });
    } finally {
      await pool.end();
    }
  });
});

// With both replicas down a commit waits for ever, and statement_timeout does not end that wait: Postgres stops the
// statement timer before it commits. This server stands for that state: every commit waits for a standby that never comes.
describe.skipIf(!testDatabaseUrl)("startSyncRelease (D8-5)", () => {
  let container = "";
  let url = "";
  let admin: pg.Pool;
  let release: { stop(): Promise<void> };
  const waiting = async () =>
    (await admin.query("SELECT application_name AS app FROM pg_stat_activity WHERE wait_event = 'SyncRep'")).rows.map((r) => r.app);

  beforeAll(async () => {
    container = execFileSync(
      "docker",
      ["run", "-d", "--rm", "-e", "POSTGRES_PASSWORD=pg", "-p", "127.0.0.1::5432", "postgres:16", "-c", "synchronous_standby_names=nobody"],
      { encoding: "utf8" },
    ).trim();
    const port = execFileSync("docker", ["port", container, "5432"], { encoding: "utf8" }).trim().split(":").at(-1);
    url = `postgres://postgres:pg@127.0.0.1:${port}/postgres`;
    // synchronous_commit off: the test's own setup must not wait for the missing standby.
    admin = new pg.Pool({ connectionString: url, options: "-c synchronous_commit=off" });
    admin.on("error", () => {});
    await vi.waitFor(() => admin.query("CREATE TABLE IF NOT EXISTS t (id int PRIMARY KEY)"), { timeout: 30_000, interval: 300 });
    release = startSyncRelease(admin, ["clms-worker", "clms-api"]);
  }, 60_000);
  afterAll(async () => {
    await release?.stop();
    await admin?.end();
    if (container) execFileSync("docker", ["rm", "-f", container]);
  });

  it("lets a worker commit return on the primary alone at once when no replica streams", async () => {
    process.env.DATABASE_URL = url;
    const pool = databasePool("clms-worker");
    try {
      const started = performance.now();
      await pool.query("INSERT INTO t VALUES (1)");
      expect(performance.now() - started).toBeLessThan(600);
      expect((await admin.query("SELECT count(*)::int AS n FROM t WHERE id = 1")).rows[0].n).toBe(1);
    } finally {
      await pool.end();
    }
  });

  // A transaction that notifies holds Postgres's notify lock until its commit ends, sync wait included; the two
  // demo children's decisions commit in parallel, so a long wait makes the second one fail on lock_timeout (1 s).
  it("lets two notifying worker commits in parallel both succeed", async () => {
    process.env.DATABASE_URL = url;
    const pool = databasePool("clms-worker");
    const decide = async (id: number) => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("INSERT INTO t VALUES ($1)", [id]);
        await c.query("SELECT pg_notify('child_status', $1)", [String(id)]);
        await c.query("COMMIT");
      } finally {
        c.release();
      }
    };
    try {
      await Promise.all([decide(10), decide(11), decide(12)]);
      expect((await admin.query("SELECT count(*)::int AS n FROM t WHERE id IN (10, 11, 12)")).rows[0].n).toBe(3);
    } finally {
      await pool.end();
    }
  });

  it("leaves the notifier's waits to the notifier", async () => {
    process.env.DATABASE_URL = url;
    const pool = databasePool("clms-notifier");
    const insert = pool.query("INSERT INTO t VALUES (20)").catch(() => {});
    try {
      await new Promise((r) => setTimeout(r, 1800));
      expect(await waiting()).toContain("clms-notifier");
    } finally {
      await admin.query("SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE application_name = 'clms-notifier'");
      await insert;
      await pool.end();
    }
  });

  it("frees an API backend only after its client answered, so the row lock is released", async () => {
    const api = new pg.Pool({ connectionString: url, application_name: "clms-api", query_timeout: 2000 });
    api.on("error", () => {});
    try {
      await expect(api.query("INSERT INTO t VALUES (2)")).rejects.toThrow("Query read timeout");
      await vi.waitFor(async () => expect(await waiting()).not.toContain("clms-api"), { timeout: 1500, interval: 100 });
      expect((await admin.query("SELECT count(*)::int AS n FROM t WHERE id = 2")).rows[0].n).toBe(1);
    } finally {
      await api.end();
    }
  });

  it("leaves other clients waiting", async () => {
    const other = new pg.Client({ connectionString: url, application_name: "psql" });
    await other.connect();
    other.on("error", () => {});
    const insert = other.query("INSERT INTO t VALUES (3)").catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    expect(await waiting()).toContain("psql");
    await admin.query("SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE application_name = 'psql'");
    await insert;
    await other.end();
  });
});
