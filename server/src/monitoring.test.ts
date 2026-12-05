import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { writeDecision } from "../../worker/src/outbox.ts";
import { createApp } from "./index.js";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, testDatabaseUrl } from "./db/test-db.js";
import { createRealtime } from "./realtime.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const PASSWORD = "Clms-demo-2026";

describe.skipIf(!testDatabaseUrl)("monitoring API", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let server: import("node:http").Server;
  let base: string;
  let cookieA: string;
  let cookieB: string;
  const realtime = createRealtime(null as unknown as pg.Pool, SECRET);
  const emitted = vi.spyOn(realtime, "emitToChild").mockResolvedValue();

  async function listen(p: pg.Pool) {
    const s = await new Promise<import("node:http").Server>((resolve) => {
      const srv = createApp(p, SECRET, realtime).listen(0, "127.0.0.1", () => resolve(srv));
    });
    return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
  }

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    await seed(db.client);
    pool = new pg.Pool({ connectionString: db.url, max: 20 });
    pool.on("error", () => {});
    ({ s: server, url: base } = await listen(pool));
    cookieA = await login("parent.a@clms.test");
    cookieB = await login("parent.b@clms.test");
  });
  afterAll(async () => {
    server.close();
    await pool.end();
    await db.drop();
  });

  async function login(email: string) {
    const res = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    return res.headers.get("set-cookie")!.split(";")[0]!;
  }
  function call(method: string, path: string, cookie?: string, body?: unknown, raw?: string, url = base) {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined || raw !== undefined) headers["content-type"] = "application/json";
    return fetch(url + path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  }
  async function addChild() {
    const res = await call("POST", "/children", cookieA, { name: "Monitoring kid" });
    return ((await res.json()) as { id: string }).id;
  }
  const put = (childId: string, body: unknown, cookie = cookieA) => call("PUT", `/children/${childId}/monitoring`, cookie, body);
  const get = (childId: string, cookie = cookieA) => call("GET", `/children/${childId}/monitoring`, cookie);
  const sessions = async (childId: string) =>
    (await pool.query("SELECT id, stopped_at IS NULL AS open FROM monitoring_sessions WHERE child_id = $1 ORDER BY started_at, id", [childId]))
      .rows as Array<{ id: string; open: boolean }>;
  async function alert(childId: string, sessionId: string, type: string, status: string) {
    const delivered = status === "DELIVERED" ? ", now()" : ", NULL";
    const { rows } = await pool.query(
      `INSERT INTO alerts (child_id, session_id, type, status, delivered_at) VALUES ($1, $2, $3, $4 ${delivered}) RETURNING id`,
      [childId, sessionId, type, status],
    );
    return rows[0].id as string;
  }
  const statusOf = async (id: string) =>
    (await pool.query("SELECT status, closed_at IS NOT NULL AS closed FROM alerts WHERE id = $1", [id])).rows[0];

  it("AC1: off cancels the PENDING alerts of the session, keeps DELIVERED, leaves other sessions alone, and emits alert:updated", async () => {
    const child = await addChild();
    await put(child, { enabled: true });
    const [old] = await sessions(child);
    await put(child, { enabled: false });
    const oldPending = await alert(child, old!.id, "OUT_OF_AREA", "PENDING");
    await put(child, { enabled: true });
    const current = (await sessions(child)).find((s) => s.open)!;
    const pending = await alert(child, current.id, "OUT_OF_AREA", "PENDING");
    const lost = await alert(child, current.id, "SIGNAL_LOST", "PENDING");
    const delivered = await alert(child, current.id, "MONITORING_FAULT", "DELIVERED");
    emitted.mockClear();

    const res = await put(child, { enabled: false });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false });
    expect(await statusOf(pending)).toEqual({ status: "CANCELLED", closed: true });
    expect(await statusOf(lost)).toEqual({ status: "CANCELLED", closed: true });
    expect(await statusOf(delivered)).toEqual({ status: "DELIVERED", closed: false });
    expect(await statusOf(oldPending)).toEqual({ status: "PENDING", closed: false });
    expect(emitted).toHaveBeenCalledWith(child, "monitoring:changed", { child_id: child, enabled: false });
    expect(emitted.mock.calls.filter((c) => c[1] === "alert:updated").map((c) => [c[0], c[1], (c[2] as { id: string }).id, (c[2] as { status: string }).status]).sort()).toEqual(
      [
        [child, "alert:updated", pending, "CANCELLED"],
        [child, "alert:updated", lost, "CANCELLED"],
      ].sort(),
    );
    expect(await (await get(child)).json()).toEqual({ enabled: false });
  });

  it("on is idempotent: two PUTs leave one open session, and each emits monitoring:changed", async () => {
    const child = await addChild();
    emitted.mockClear();
    expect(await (await put(child, { enabled: true })).json()).toEqual({ enabled: true });
    expect(await (await put(child, { enabled: true })).json()).toEqual({ enabled: true });
    expect(emitted).toHaveBeenCalledTimes(2);
    expect(emitted).toHaveBeenLastCalledWith(child, "monitoring:changed", { child_id: child, enabled: true });
    expect((await sessions(child)).filter((s) => s.open)).toHaveLength(1);
    expect(await (await get(child)).json()).toEqual({ enabled: true });
  });

  it("off is idempotent, also for a child that never had a session", async () => {
    const child = await addChild();
    expect(await (await put(child, { enabled: false })).json()).toEqual({ enabled: false });
    await put(child, { enabled: true });
    await put(child, { enabled: false });
    expect(await (await put(child, { enabled: false })).json()).toEqual({ enabled: false });
    expect(await sessions(child)).toHaveLength(1);
  });

  it("AC2: a write that fails in the middle of the off transaction rolls back the stop", async () => {
    const child = await addChild();
    await put(child, { enabled: true });
    const [s] = await sessions(child);
    const pending = await alert(child, s!.id, "OUT_OF_AREA", "PENDING");
    const dropsOnCancel = {
      query: pool.query.bind(pool),
      connect: async () => {
        const c = new pg.Client({ connectionString: db.url });
        await c.connect();
        const run = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
        c.query = ((text: unknown, ...rest: unknown[]) => {
          if (typeof text === "string" && text.startsWith("UPDATE alerts")) {
            const err = Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" });
            return Promise.reject(err);
          }
          return run(text, ...rest);
        }) as typeof c.query;
        (c as unknown as { release: (destroy?: boolean) => void }).release = () => void c.end();
        return c;
      },
    } as unknown as pg.Pool;
    const { s: srv, url } = await listen(dropsOnCancel);
    emitted.mockClear();
    const res = await call("PUT", `/children/${child}/monitoring`, cookieA, { enabled: false }, undefined, url);
    srv.close();
    expect(res.status).toBe(503);
    expect(emitted).not.toHaveBeenCalled();
    expect(await statusOf(pending)).toEqual({ status: "PENDING", closed: false });
    expect((await sessions(child)).filter((x) => x.open)).toHaveLength(1);
  });

  // B8 D8-4: with both replicas down a COMMIT waits for ever; the client's query_timeout must give the answer in <= 3 s.
  it("a COMMIT that does not answer gives 503 DEGRADED within 3 s and does not say nothing changed", async () => {
    const child = await addChild();
    await put(child, { enabled: true });
    const hangingCommit = {
      query: pool.query.bind(pool),
      connect: async () => {
        const c = new pg.Client({ connectionString: db.url, query_timeout: 2000 });
        await c.connect();
        const run = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
        c.query = ((text: unknown, ...rest: unknown[]) => run(text === "COMMIT" ? "SELECT pg_sleep(10)" : text, ...rest)) as typeof c.query;
        (c as unknown as { release: (destroy?: boolean) => void }).release = () => void c.end();
        return c;
      },
    } as unknown as pg.Pool;
    const { s: srv, url } = await listen(hangingCommit);
    const started = performance.now();
    const res = await call("PUT", `/children/${child}/monitoring`, cookieA, { enabled: false }, undefined, url);
    const elapsed = performance.now() - started;
    srv.close();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: "DEGRADED", message: "The database did not confirm the change. Reload to see the current state." });
    expect(elapsed).toBeLessThan(3000);
  });

  it.each([
    ["a query timeout", new Error("Query read timeout")],
    ["a lost connection", new Error("Connection terminated unexpectedly")],
    ["an admin shutdown", Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" })],
    ["a crash shutdown", Object.assign(new Error("terminating connection due to crash of another server process"), { code: "57P02" })],
  ])("a read that fails on %s says nothing changed", async (_label, err) => {
    const child = await addChild();
    const fails = {
      query: (text: unknown, ...rest: unknown[]) =>
        String(text).startsWith("SELECT EXISTS") ? Promise.reject(err) : (pool.query as (...a: unknown[]) => unknown)(text, ...rest),
      connect: pool.connect.bind(pool),
    } as unknown as pg.Pool;
    const { s: srv, url } = await listen(fails);
    const res = await call("GET", `/children/${child}/monitoring`, cookieA, undefined, undefined, url);
    srv.close();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: "DEGRADED", message: "The database is unavailable. Nothing changed." });
  });

  // B8 R7: a stop that does not see a pending, unconfirmed start must not answer 200 "off" while the start lands.
  it("a request behind a pending write waits and answers 503, not a wrong 200", async () => {
    const child = await addChild();
    const hangingCommit = {
      query: pool.query.bind(pool),
      connect: async () => {
        const c = new pg.Client({ connectionString: db.url, query_timeout: 2000 });
        await c.connect();
        const run = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
        c.query = ((text: unknown, ...rest: unknown[]) => run(text === "COMMIT" ? "SELECT pg_sleep(4)" : text, ...rest)) as typeof c.query;
        (c as unknown as { release: (destroy?: boolean) => void }).release = () => void c.end();
        return c;
      },
    } as unknown as pg.Pool;
    const timeouts = new pg.Pool({ connectionString: db.url, query_timeout: 2000 });
    timeouts.on("error", () => {});
    const a = await listen(hangingCommit);
    const b = await listen(timeouts);
    const start = call("PUT", `/children/${child}/monitoring`, cookieA, { enabled: true }, undefined, a.url);
    await new Promise((r) => setTimeout(r, 300));
    const stop = await call("PUT", `/children/${child}/monitoring`, cookieA, { enabled: false }, undefined, b.url);
    expect((await start).status).toBe(503);
    a.s.close();
    b.s.close();
    await timeouts.end();
    // The given-up backends still sleep or wait for the lock; the D5-10 tests below count lock waiters.
    await pool.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND (query = 'SELECT pg_sleep(4)' OR wait_event_type = 'Lock')",
    );
    expect(stop.status).toBe(503);
  });

  it("AC3: the state survives a new app on a new pool", async () => {
    const child = await addChild();
    await put(child, { enabled: true });
    const pool2 = new pg.Pool({ connectionString: db.url });
    const { s: srv, url } = await listen(pool2);
    const state = async () => (await call("GET", `/children/${child}/monitoring`, cookieA, undefined, undefined, url)).json();
    expect(await state()).toEqual({ enabled: true });
    await put(child, { enabled: false });
    expect(await state()).toEqual({ enabled: false });
    srv.close();
    await pool2.end();
  });

  it.each([
    ["missing", {}],
    ["a string", { enabled: "yes" }],
    ["null", { enabled: null }],
    ["a number", { enabled: 1 }],
  ])("400 VALIDATION on field enabled when enabled is %s", async (_label, body) => {
    const child = await addChild();
    const res = await put(child, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "VALIDATION", details: { field: "enabled" } });
    expect(await sessions(child)).toEqual([]);
  });

  it("400 on malformed JSON and on a non-object body", async () => {
    const child = await addChild();
    expect((await call("PUT", `/children/${child}/monitoring`, cookieA, undefined, "{nope")).status).toBe(400);
    expect((await put(child, [true])).status).toBe(400);
  });

  it("404 for another parent's child on GET and PUT, and nothing changes", async () => {
    const child = await addChild();
    expect((await get(child, cookieB)).status).toBe(404);
    expect((await put(child, { enabled: true }, cookieB)).status).toBe(404);
    expect(await sessions(child)).toEqual([]);
  });

  it("401 without a session", async () => {
    const child = await addChild();
    expect((await call("GET", `/children/${child}/monitoring`)).status).toBe(401);
    expect((await call("PUT", `/children/${child}/monitoring`, undefined, { enabled: true })).status).toBe(401);
  });

  describe("D5-10: a stop and a decision on one session", () => {
    const locked = async () =>
      expect(
        (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows,
      ).toHaveLength(1);

    async function decisionOf(child: string) {
      await put(child, { enabled: true });
      const [s] = await sessions(child);
      const area = await pool.query(
        "INSERT INTO areas (child_id, version, kind, center_lat, center_lon, radius_m) VALUES ($1, 1, 'circle', 10.77, 106.66, 50) RETURNING id",
        [child],
      );
      const lease = await pool.query(
        "INSERT INTO worker_leases (child_id, worker_id, expires_at) VALUES ($1, 'w1', now() + interval '15 seconds') RETURNING token",
        [child],
      );
      const write = (client: pg.PoolClient) =>
        writeDecision(client, {
          childId: child,
          sessionId: s!.id,
          areaId: area.rows[0].id,
          workerId: "w1",
          token: lease.rows[0].token,
          fix: { device_id: "d", lat: 10.9, lon: 106.9, recorded_at: new Date().toISOString() },
          result: "OUTSIDE",
          votes: { A: "OUTSIDE", B: "OUTSIDE", C: "OUTSIDE" },
          reason: null,
          alert: null,
          latencyMs: 1,
          events: [],
        });
      return { sessionId: s!.id, write };
    }

    it("the decision holds the session lock: the stop waits, then cancels the new alert", async () => {
      const child = await addChild();
      const { sessionId, write } = await decisionOf(child);
      const client = await pool.connect();
      const query = client.query.bind(client);
      let stop: Promise<Response> | undefined;
      // Pauses the decision right after it locks the session row, until the stop waits for that lock.
      client.query = (async (sql: string, params?: unknown[]) => {
        const result = await query(sql, params);
        if (!stop && sql.includes("FROM monitoring_sessions")) {
          stop = put(child, { enabled: false });
          await vi.waitFor(locked);
        }
        return result;
      }) as typeof client.query;
      try {
        expect(await write(client)).not.toBeNull();
      } finally {
        // true destroys the client: its query is patched, so it must not return to the pool.
        client.release(true);
      }
      expect((await stop)!.status).toBe(200);
      const { rows } = await pool.query("SELECT status FROM alerts WHERE session_id = $1", [sessionId]);
      expect(rows).toEqual([{ status: "CANCELLED" }]);
    });

    it("the stop holds the session lock: the decision is refused and writes no alert", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const child = await addChild();
      const { sessionId, write } = await decisionOf(child);
      const stopper = await pool.connect();
      await stopper.query("BEGIN");
      await stopper.query("UPDATE monitoring_sessions SET stopped_at = now() WHERE id = $1", [sessionId]);
      const client = await pool.connect();
      const decision = write(client);
      await vi.waitFor(locked);
      await stopper.query("COMMIT");
      stopper.release();
      expect(await decision).toBeNull();
      client.release();
      warn.mockRestore();
      expect((await pool.query("SELECT 1 FROM alerts WHERE session_id = $1", [sessionId])).rows).toEqual([]);
    });
  });
});
