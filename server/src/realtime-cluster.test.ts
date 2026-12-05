import type { AddressInfo } from "node:net";
import pg from "pg";
import { io as connect, type Socket } from "socket.io-client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startAlertPush } from "./alert-push.ts";
import { createApp } from "./index.js";
import { createRealtime } from "./realtime.ts";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, testDatabaseUrl } from "./db/test-db.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const CHILD_A = "00000000-0000-4000-8000-0000000000a2";

// CM-69 D7-9: an event caused by a request on one server reaches the sockets of the other server too.
describe.skipIf(!testDatabaseUrl)("realtime across two servers (D7-9)", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  const nodes: Array<{ pool: pg.Pool; base: string; close: () => Promise<void> }> = [];
  const sockets: Socket[] = [];
  let cookie: string;

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    await seed(db.client);
    for (let i = 0; i < 2; i++) {
      const pool = new pg.Pool({ connectionString: db.url });
      const realtime = createRealtime(pool, SECRET);
      const server = await new Promise<import("node:http").Server>((resolve) => {
        const s = createApp(pool, SECRET, realtime).listen(0, "127.0.0.1", () => resolve(s));
      });
      realtime.io.attach(server);
      const push = startAlertPush(db.url, pool, realtime, 100);
      nodes.push({
        pool,
        base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        close: async () => {
          await push.close();
          await realtime.io.close();
          await pool.end();
        },
      });
    }
    await vi.waitFor(async () => {
      const { rows } = await db.client.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND query LIKE '%LISTEN realtime%' AND state = 'idle'",
      );
      expect(rows).toHaveLength(2);
    });
    const res = await fetch(`${nodes[0]!.base}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "parent.a@clms.test", password: "Clms-demo-2026" }),
    });
    cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  });
  afterAll(async () => {
    sockets.forEach((s) => s.close());
    for (const n of nodes) await n.close();
    await db.drop();
  });
  beforeEach(() => db.client.query("TRUNCATE alerts, monitoring_sessions, rate_limits CASCADE"));

  async function open(node: number) {
    const socket = connect(nodes[node]!.base, { extraHeaders: { cookie }, transports: ["websocket"], reconnection: false });
    sockets.push(socket);
    const events: Array<[string, unknown]> = [];
    for (const name of ["alert:updated", "monitoring:changed"]) socket.on(name, (p) => events.push([name, p]));
    await new Promise((resolve, reject) => {
      socket.on("connect", () => resolve(undefined));
      socket.on("connect_error", reject);
    });
    return events;
  }
  const call = (node: number, method: string, path: string, body?: unknown) =>
    fetch(nodes[node]!.base + path, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const settle = () => new Promise((r) => setTimeout(r, 300));

  it("monitoring:changed from server 1 reaches a socket on server 2, once on each server", async () => {
    const onOne = await open(0);
    const onTwo = await open(1);
    expect((await call(0, "PUT", `/children/${CHILD_A}/monitoring`, { enabled: true })).status).toBe(200);
    await vi.waitFor(() => expect(onTwo).toEqual([["monitoring:changed", { child_id: CHILD_A, enabled: true }]]));
    await settle();
    expect(onOne).toEqual([["monitoring:changed", { child_id: CHILD_A, enabled: true }]]);
    expect(onTwo).toHaveLength(1);
  });

  it("B7-R1: a child added on server 1 reaches a socket of the same parent on server 2", async () => {
    const onTwo = await open(1);
    const res = await call(0, "POST", "/children", { name: "Late" });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect((await call(0, "PUT", `/children/${id}/monitoring`, { enabled: true })).status).toBe(200);
    await vi.waitFor(() => expect(onTwo).toEqual([["monitoring:changed", { child_id: id, enabled: true }]]));
  });

  it("an ack on server 1 and a stop on server 1 reach a socket on server 2 in order", async () => {
    const onTwo = await open(1);
    const session = (await db.client.query("INSERT INTO monitoring_sessions (child_id) VALUES ($1) RETURNING id", [CHILD_A])).rows[0].id;
    const insert = async () =>
      (
        await db.client.query("INSERT INTO alerts (child_id, session_id, type) VALUES ($1, $2, 'OUT_OF_AREA') RETURNING id", [CHILD_A, session])
      ).rows[0].id as string;
    const acked = await insert();
    expect((await call(0, "POST", `/alerts/${acked}/ack`)).status).toBe(200);
    await vi.waitFor(() => expect(onTwo).toEqual([["alert:updated", expect.objectContaining({ id: acked, status: "ACKED" })]]));

    await db.client.query("UPDATE alerts SET closed_at = now() WHERE id = $1", [acked]);
    const pending = await insert();
    expect((await call(0, "PUT", `/children/${CHILD_A}/monitoring`, { enabled: false })).status).toBe(200);
    await vi.waitFor(() => expect(onTwo).toHaveLength(3));
    expect(onTwo.slice(1)).toEqual([
      ["alert:updated", expect.objectContaining({ id: pending, status: "CANCELLED" })],
      ["monitoring:changed", { child_id: CHILD_A, enabled: false }],
    ]);
  });
});
