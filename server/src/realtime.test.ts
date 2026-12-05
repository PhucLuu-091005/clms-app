import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import pg from "pg";
import { io as connect, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./index.js";
import { createRealtime } from "./realtime.ts";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, testDatabaseUrl } from "./db/test-db.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const PASSWORD = "Clms-demo-2026";
const ORIGIN = "https://localhost:18443";

describe.skipIf(!testDatabaseUrl)("AC2: Socket.IO rooms follow ownership", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let server: import("node:http").Server;
  let realtime: ReturnType<typeof createRealtime>;
  let base: string;
  let cookieA: string;
  let cookieB: string;
  let childB: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    await seed(db.client);
    pool = new pg.Pool({ connectionString: db.url });
    realtime = createRealtime(pool, SECRET, [ORIGIN]);
    server = await new Promise((resolve) => {
      const s = createApp(pool, SECRET, realtime).listen(0, "127.0.0.1", () => resolve(s));
    });
    realtime.io.attach(server);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cookieA = await login("parent.a@clms.test");
    cookieB = await login("parent.b@clms.test");
    childB = (await pool.query("SELECT id FROM children WHERE name = 'Child B'")).rows[0].id;
  });
  afterAll(async () => {
    sockets.forEach((s) => s.close());
    await realtime.io.close();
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
  function open(cookie?: string, origin?: string): Promise<Socket> {
    const extraHeaders = { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) };
    const socket = connect(base, { extraHeaders, transports: ["websocket"], reconnection: false });
    sockets.push(socket);
    return new Promise((resolve, reject) => {
      socket.on("connect", () => resolve(socket));
      socket.on("connect_error", reject);
    });
  }
  const received = (socket: Socket, event: string) => {
    const list: unknown[] = [];
    socket.on(event, (payload) => list.push(payload));
    return list;
  };
  const settle = () => new Promise((r) => setTimeout(r, 150));

  it("delivers a child event to the owner only", async () => {
    const a = await open(cookieA);
    const b = await open(cookieB);
    const gotA = received(a, "child:status");
    const gotB = received(b, "child:status");
    realtime.emitLocal(childB, "child:status", { child_id: childB } as never);
    await settle();
    expect(gotB).toEqual([{ child_id: childB }]);
    expect(gotA).toEqual([]);
  });

  // D7-8: allowRequest refuses the handshake before engine.io allocates a session id.
  it("refuses a socket without a cookie, with a forged cookie or from an unlisted origin, before a sid exists", async () => {
    const before = realtime.io.engine.clientsCount;
    await expect(open()).rejects.toThrow();
    await expect(open("clms_session=forged.token.value")).rejects.toThrow();
    await expect(open(cookieA, "https://evil.example")).rejects.toThrow();
    expect(realtime.io.engine.clientsCount).toBe(before);
    const a = await open(cookieA, ORIGIN);
    expect(a.connected).toBe(true);
  });

  it("refuses the polling transport", async () => {
    const res = await fetch(`${base}/socket.io/?EIO=4&transport=polling`, { headers: { cookie: cookieA } });
    expect(res.status).toBe(400);
  });

  it("lets a client emit nothing that joins a room", async () => {
    const a = await open(cookieA);
    const gotA = received(a, "child:status");
    a.emit("join", `child:${childB}`);
    a.emit("subscribe", childB);
    await settle();
    realtime.emitLocal(childB, "child:status", { child_id: childB } as never);
    await settle();
    expect(gotA).toEqual([]);
  });

  it("joins a child added while the socket is connected", async () => {
    const a = await open(cookieA);
    const got = received(a, "child:status");
    const res = await fetch(`${base}/children`, {
      method: "POST",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify({ name: "Late" }),
    });
    const { id } = (await res.json()) as { id: string };
    realtime.emitLocal(id, "child:status", { child_id: id } as never);
    await settle();
    expect(got).toEqual([{ child_id: id }]);
  });

  it("disconnects a socket when its session token expires", async () => {
    const token = jwt.sign({ sub: "00000000-0000-4000-8000-0000000000a1" }, SECRET, { algorithm: "HS256", expiresIn: 1 });
    const a = await open(`clms_session=${token}`);
    const gone = new Promise((resolve) => a.on("disconnect", resolve));
    await expect(Promise.race([gone, new Promise((r) => setTimeout(() => r("still open"), 2500))])).resolves.toBe("io server disconnect");
  });
});
