import http from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createInternalServer, createNotifier } from "./notifier.ts";
import { writeDecision } from "./outbox.ts";
import { CHILD, CENTRE, DEVICE, count, openMonitoring, testDatabaseUrl, workerDb } from "./test-db.ts";

const TOKEN = "internal-token-internal-token-0123456789";

describe.skipIf(!testDatabaseUrl)("notifier", () => {
  let db: Awaited<ReturnType<typeof workerDb>>;
  let pool: pg.Pool;
  let listener: pg.Client;
  let pushed: string[];
  let ids: { sessionId: string; areaId: string };
  const settle = () => new Promise((r) => setTimeout(r, 100));
  const addAlert = async (type = "OUT_OF_AREA") =>
    (await pool.query("INSERT INTO alerts (child_id, session_id, type) VALUES ($1, $2, $3) RETURNING id", [CHILD, ids.sessionId, type]))
      .rows[0].id as string;
  const state = async (id: string) =>
    (
      await pool.query(
        "SELECT attempts, status, round(extract(epoch FROM next_attempt_at - now()))::int AS wait_s FROM alerts WHERE id = $1",
        [id],
      )
    ).rows[0];
  const makeDue = () => pool.query("UPDATE alerts SET next_attempt_at = now() - interval '1 second'");

  beforeAll(async () => {
    db = await workerDb();
    pool = db.pool;
    listener = new pg.Client({ connectionString: db.url });
    await listener.connect();
    await listener.query("LISTEN alert_push");
    listener.on("notification", (n) => pushed.push(n.payload!));
  });
  afterAll(async () => {
    await listener.end();
    await db.close();
  });
  beforeEach(async () => {
    ids = await openMonitoring(pool);
    pushed = [];
  });

  describe("tick", () => {
    it("FT-9: sends each due PENDING alert with pg_notify and backs off 1, 2, 4, 5, 5 s without giving up", async () => {
      const id = await addAlert();
      const notifier = createNotifier({ pool, notifierId: "n1" });
      const waits: number[] = [];
      for (let i = 0; i < 6; i++) {
        await makeDue();
        await notifier.tick();
        waits.push((await state(id)).wait_s);
      }
      await settle();
      expect(pushed).toEqual(Array(6).fill(id));
      expect(waits).toEqual([1, 2, 4, 5, 5, 5]);
      expect(await state(id)).toMatchObject({ attempts: 6, status: "PENDING" });
      expect(await count(pool, "heartbeats WHERE component = 'notifier:n1'")).toBe(1);
    });

    it("sends nothing before next_attempt_at and nothing once DELIVERED", async () => {
      const id = await addAlert();
      const notifier = createNotifier({ pool, notifierId: "n1" });
      await notifier.tick();
      await notifier.tick();
      await makeDue();
      await pool.query("UPDATE alerts SET status = 'DELIVERED', delivered_at = now()");
      await notifier.tick();
      await settle();
      expect(pushed).toEqual([id]);
    });

    it("CM-34 AC4: an alert committed by a worker that then dies is still sent", async () => {
      const lease = await pool.query(
        "INSERT INTO worker_leases (child_id, worker_id, expires_at) VALUES ($1, 'w1', now() + interval '15 seconds') RETURNING token",
        [CHILD],
      );
      const client = await pool.connect();
      await writeDecision(client, {
        childId: CHILD,
        ...ids,
        workerId: "w1",
        token: lease.rows[0].token,
        fix: { device_id: DEVICE, ...CENTRE, recorded_at: new Date().toISOString() },
        result: "OUTSIDE",
        votes: { A: "OUTSIDE", B: "OUTSIDE", C: "OUTSIDE" },
        reason: null,
        alert: null,
        latencyMs: 1,
        events: [],
      });
      client.release();
      await createNotifier({ pool, notifierId: "n2" }).tick();
      await settle();
      expect(pushed).toHaveLength(1);
    });

    it("AC8: a row another notifier holds is skipped, so two notifiers never send it twice at once", async () => {
      const held = await addAlert();
      const free = await addAlert("MONITORING_FAULT");
      const other = await pool.connect();
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM alerts WHERE id = $1 FOR UPDATE", [held]);
      await Promise.all([createNotifier({ pool, notifierId: "n1" }).tick(), createNotifier({ pool, notifierId: "n2" }).tick()]);
      await other.query("ROLLBACK");
      other.release();
      await settle();
      expect(pushed).toEqual([free]);
    });

    it("D9-3: two notifiers ticking at once send each of 40 due alerts exactly once in one round", async () => {
      await pool.query(
        "INSERT INTO alerts (child_id, session_id, type, closed_at) SELECT $1, $2, 'OUT_OF_AREA', now() FROM generate_series(1, 40)",
        [CHILD, ids.sessionId],
      );
      const other = new pg.Pool({ connectionString: db.url });
      try {
        const n1 = createNotifier({ pool, notifierId: "notifier-1" });
        const n2 = createNotifier({ pool: other, notifierId: "notifier-2" });
        await Promise.all(Array.from({ length: 5 }, () => [n1.tick(), n2.tick()]).flat());
      } finally {
        await other.end();
      }
      await settle();
      expect(pushed).toHaveLength(40);
      expect(new Set(pushed).size).toBe(40);
    });
  });

  describe("POST /internal/monitoring-fault", () => {
    let server: import("node:http").Server;
    let url: string;
    beforeAll(async () => {
      server = createInternalServer({ pool, token: TOKEN, healthy: () => true });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    const post = (body: unknown, token: string | null = TOKEN) =>
      fetch(`${url}/internal/monitoring-fault`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token === null ? {} : { "x-internal-token": token }) },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    it("AC9: raises one MONITORING_FAULT per open session with decision_id NULL, and no duplicate while open", async () => {
      await pool.query("INSERT INTO monitoring_sessions (child_id) SELECT id FROM children WHERE id <> $1", [CHILD]);
      const res = await post({ reason: "worker heartbeat older than 15 s" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ created: 2 });
      expect(await count(pool, "alerts WHERE type = 'MONITORING_FAULT' AND decision_id IS NULL AND status = 'PENDING'")).toBe(2);
      expect(await (await post({ reason: "again" })).json()).toEqual({ created: 0 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("worker heartbeat older than 15 s"));
    });

    it("AC9: child_id limits the alert to that child's session; a stopped session gets none", async () => {
      await pool.query("INSERT INTO monitoring_sessions (child_id, stopped_at) SELECT id, now() FROM children WHERE id <> $1", [CHILD]);
      const other = (await pool.query("SELECT id FROM children WHERE id <> $1", [CHILD])).rows[0].id;
      expect(await (await post({ reason: "x", child_id: other })).json()).toEqual({ created: 0 });
      expect(await (await post({ reason: "x", child_id: CHILD })).json()).toEqual({ created: 1 });
    });

    it.each([
      ["no token", null],
      ["a wrong token", "x".repeat(40)],
      ["a token prefix", TOKEN.slice(0, 32)],
    ])("AC9: answers 401 for %s and creates nothing", async (_name, token) => {
      expect((await post({ reason: "x" }, token)).status).toBe(401);
      expect(await count(pool, "alerts")).toBe(0);
    });

    it.each([
      ["not JSON", "{"],
      ["an array", [{ reason: "x" }]],
      ["no reason", {}],
      ["an empty reason", { reason: "" }],
      ["a reason over 200 characters", { reason: "x".repeat(201) }],
      ["a bad child_id", { reason: "x", child_id: "not-a-uuid" }],
      ["an unknown field", { reason: "x", level: 1 }],
      ["a body over 4 KB", { reason: "x", pad: "y".repeat(5000) }],
    ])("AC9: answers 400 for %s and creates nothing", async (_name, body) => {
      expect((await post(body)).status).toBe(400);
      expect(await count(pool, "alerts")).toBe(0);
    });

    const raw = (headers: Record<string, string>, body: string) =>
      new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = http.request(`${url}/internal/monitoring-fault`, { method: "POST", headers }, (res) => {
          res.resume();
          resolve(res);
        });
        req.on("error", reject);
        req.end(body);
      });

    it("closes the connection after a 401 or an over-limit body instead of reading it to the end", async () => {
      const big = JSON.stringify({ reason: "x", pad: "y".repeat(5000) });
      const unauthorized = await raw({ "x-internal-token": "wrong" }, big);
      expect([unauthorized.statusCode, unauthorized.headers.connection]).toEqual([401, "close"]);
      const tooBig = await raw({ "x-internal-token": TOKEN }, big);
      expect([tooBig.statusCode, tooBig.headers.connection]).toEqual([400, "close"]);
    });

    it("survives a caller that drops the connection in the middle of the body", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        const req = http.request(`${url}/internal/monitoring-fault`, {
          method: "POST",
          headers: { "x-internal-token": TOKEN, "content-length": "1000" },
        });
        req.on("error", () => {});
        req.write('{"reason":');
        await new Promise((r) => setTimeout(r, 50));
        req.destroy();
        await new Promise((r) => setTimeout(r, 100));
        expect(unhandled).not.toHaveBeenCalled();
        expect((await fetch(`${url}/health`)).status).toBe(200);
      } finally {
        process.off("unhandledRejection", unhandled);
        error.mockRestore();
      }
    });

    it("answers /health and 404 elsewhere", async () => {
      expect((await fetch(`${url}/health`)).status).toBe(200);
      expect((await fetch(`${url}/internal/monitoring-fault`)).status).toBe(404);
      expect((await fetch(`${url}/other`, { method: "POST" })).status).toBe(404);
    });
  });
});
