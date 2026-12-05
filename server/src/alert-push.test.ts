import type { AddressInfo } from "node:net";
import pg from "pg";
import { io as connect, type Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startAlertPush } from "./alert-push.ts";
import { loadStatus } from "./status.ts";
import { createApp } from "./index.js";
import { createRealtime } from "./realtime.ts";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, NO_LIMITS, testDatabaseUrl } from "./db/test-db.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const CHILD_A = "00000000-0000-4000-8000-0000000000a2";

// D8-7: a connect to a dead primary must fail fast, and a silently dropped idle LISTEN connection must be noticed.
describe("alert push listener", () => {
  it("connects with a 2 s timeout and TCP keepalive after 10 s idle", async () => {
    const Real = pg.Client;
    const created = vi.spyOn(pg, "Client").mockImplementation(function (config?: string | pg.ClientConfig) {
      return new Real(config);
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const push = startAlertPush("postgres://x:x@127.0.0.1:1/x", {} as pg.Pool, {} as ReturnType<typeof createRealtime>, 60_000);
    await push.close();
    expect(created).toHaveBeenCalledWith(
      expect.objectContaining({ connectionTimeoutMillis: 2000, keepAlive: true, keepAliveInitialDelayMillis: 10_000 }),
    );
    created.mockRestore();
    error.mockRestore();
  });
});

describe.skipIf(!testDatabaseUrl)("alert push (CM-67)", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let server: import("node:http").Server;
  let realtime: ReturnType<typeof createRealtime>;
  let push: ReturnType<typeof startAlertPush>;
  let base: string;
  let alertId: string;
  const sockets: Socket[] = [];

  // The listener's last statement is its LISTEN, so pg_stat_activity shows when it is ready.
  const listener = () =>
    vi.waitFor(async () => {
      const { rows } = await pool.query(
        "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query = 'LISTEN alert_push; LISTEN child_status; LISTEN realtime' AND state = 'idle'",
      );
      expect(rows).toHaveLength(1);
      return rows[0].pid as number;
    });
  const notify = () => pool.query("SELECT pg_notify('alert_push', $1)", [alertId]);
  const settle = () => new Promise((r) => setTimeout(r, 200));

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    await seed(db.client);
    pool = new pg.Pool({ connectionString: db.url });
    realtime = createRealtime(pool, SECRET);
    server = await new Promise((resolve) => {
      const s = createApp(pool, SECRET, realtime, { limits: NO_LIMITS }).listen(0, "127.0.0.1", () => resolve(s));
    });
    realtime.io.attach(server);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    push = startAlertPush(db.url, pool, realtime, 100);
    await listener();
  });
  afterEach(() => sockets.splice(0).forEach((s) => s.close()));
  afterAll(async () => {
    await push.close();
    await realtime.io.close();
    await pool.end();
    await db.drop();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE alerts, monitoring_sessions CASCADE");
    const session = await pool.query("INSERT INTO monitoring_sessions (child_id) VALUES ($1) RETURNING id", [CHILD_A]);
    alertId = (
      await pool.query("INSERT INTO alerts (child_id, session_id, type) VALUES ($1, $2, 'OUT_OF_AREA') RETURNING id", [
        CHILD_A,
        session.rows[0].id,
      ])
    ).rows[0].id;
  });

  async function open(email: string, ack: boolean) {
    const res = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "Clms-demo-2026" }),
    });
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const socket = connect(base, { extraHeaders: { cookie }, transports: ["websocket"], reconnection: false });
    sockets.push(socket);
    const got = {
      new: [] as Array<{ id: string; status: string }>,
      updated: [] as Array<{ id: string; status: string }>,
      status: [] as Array<Record<string, unknown>>,
    };
    socket.on("child:status", (s) => got.status.push(s));
    socket.on("alert:new", (alert, delivered) => {
      got.new.push(alert);
      if (ack) delivered();
    });
    socket.on("alert:updated", (alert) => got.updated.push(alert));
    await new Promise((resolve, reject) => {
      socket.on("connect", () => resolve(undefined));
      socket.on("connect_error", reject);
    });
    return got;
  }
  const status = async () => (await pool.query("SELECT status, delivered_at FROM alerts WHERE id = $1", [alertId])).rows[0];

  it("emits alert:new to the owner only; delivered() sets DELIVERED and emits alert:updated", async () => {
    const a = await open("parent.a@clms.test", true);
    const b = await open("parent.b@clms.test", true);
    await notify();
    await vi.waitFor(async () => expect((await status()).status).toBe("DELIVERED"));
    await settle();
    expect(a.new).toEqual([expect.objectContaining({ id: alertId, child_id: CHILD_A, type: "OUT_OF_AREA", status: "PENDING" })]);
    expect(a.updated).toEqual([expect.objectContaining({ id: alertId, status: "DELIVERED" })]);
    expect((await status()).delivered_at).not.toBeNull();
    expect(b.new).toEqual([]);
    expect(b.updated).toEqual([]);
  });

  it("AC8: a resend after DELIVERED (lost ack race) emits nothing; two tabs give one DELIVERED update", async () => {
    const one = await open("parent.a@clms.test", true);
    const two = await open("parent.a@clms.test", true);
    await notify();
    await vi.waitFor(async () => expect((await status()).status).toBe("DELIVERED"));
    await notify();
    await settle();
    expect(one.new).toHaveLength(1);
    expect(two.new).toHaveLength(1);
    expect(one.updated).toHaveLength(1);
  });

  it("AC7: without a delivered() call the alert stays PENDING for the next resend", async () => {
    const a = await open("parent.a@clms.test", false);
    await notify();
    await notify();
    await vi.waitFor(() => expect(a.new).toHaveLength(2));
    expect((await status()).status).toBe("PENDING");
  });

  it("D6-1: a child_status notify emits child:status with the GET status to the owner only", async () => {
    const a = await open("parent.a@clms.test", true);
    const b = await open("parent.b@clms.test", true);
    await pool.query("SELECT pg_notify('child_status', $1)", [CHILD_A]);
    await vi.waitFor(() => expect(a.status).toHaveLength(1));
    await settle();
    expect(a.status[0]).toEqual({ ...(await loadStatus(pool, CHILD_A)), child_id: CHILD_A });
    expect(a.status[0]).toMatchObject({ monitoring_enabled: true, decision: null, reason: "NO_AREA" });
    expect(b.status).toEqual([]);
    expect(a.new).toEqual([]);
  });

  it("D4-7: the listener reconnects after its connection is lost", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await open("parent.a@clms.test", true);
    const old = await listener();
    await pool.query("SELECT pg_terminate_backend($1)", [old]);
    await vi.waitFor(async () => expect(await listener()).not.toBe(old), { timeout: 3000 });
    error.mockRestore();
    await notify();
    await vi.waitFor(() => expect(a.new).toHaveLength(1));
  });
});
