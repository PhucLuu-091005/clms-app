import type { AddressInfo } from "node:net";
import pg from "pg";
import { io as connect, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./index.js";
import { createRealtime } from "./realtime.ts";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, testDatabaseUrl } from "./db/test-db.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const LB1 = "https://localhost:18443";
const LB2 = "https://localhost:18444";

describe.skipIf(!testDatabaseUrl)("helmet and CORS (CM-61, D7-2, D7-7)", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let server: import("node:http").Server;
  let base: string;

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    pool = new pg.Pool({ connectionString: db.url });
    server = await new Promise((resolve) => {
      const s = createApp(pool, SECRET, undefined, { corsOrigins: [LB1, LB2] }).listen(0, "127.0.0.1", () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.close();
    await pool.end();
    await db.drop();
  });

  it("answers with helmet headers and without HSTS", async () => {
    const res = await fetch(`${base}/auth/me`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res.headers.get("strict-transport-security")).toBeNull();
    expect(res.headers.get("x-powered-by")).toBeNull();
  });

  it("allows a listed origin with credentials", async () => {
    for (const origin of [LB1, LB2]) {
      const res = await fetch(`${base}/auth/me`, { headers: { origin } });
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("access-control-allow-credentials")).toBe("true");
      expect(res.headers.get("vary")).toMatch(/Origin/);
    }
  });

  it("answers a preflight from a listed origin with 204 and the allowed methods", async () => {
    const res = await fetch(`${base}/alerts/x/ack`, {
      method: "OPTIONS",
      headers: { origin: LB2, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(LB2);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    expect(res.headers.get("access-control-allow-methods")).toMatch(/PUT/);
    expect(res.headers.get("access-control-allow-headers")).toMatch(/Content-Type/i);
  });

  it("gives an unlisted origin no CORS headers, on a request or a preflight", async () => {
    const plain = await fetch(`${base}/auth/me`, { headers: { origin: "https://evil.example" } });
    const preflight = await fetch(`${base}/children`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    for (const res of [plain, preflight]) {
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
      expect(res.headers.get("access-control-allow-methods")).toBeNull();
      expect(res.headers.get("vary")).toMatch(/Origin/);
    }
  });
});

describe.skipIf(!testDatabaseUrl)("CM-73: IDOR on every child and alert route, socket flood", () => {
  const CHILD_B = "00000000-0000-4000-8000-0000000000b2";
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let realtime: ReturnType<typeof createRealtime>;
  let base: string;
  let cookieA: string;
  let cookieB: string;
  let alertB: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    await seed(db.client);
    pool = new pg.Pool({ connectionString: db.url });
    realtime = createRealtime(pool, SECRET, [LB1]);
    app = createApp(pool, SECRET, realtime);
    const server = await new Promise<import("node:http").Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    realtime.io.attach(server);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cookieA = await login("parent.a@clms.test");
    cookieB = await login("parent.b@clms.test");
    const session = (await pool.query("INSERT INTO monitoring_sessions (child_id) VALUES ($1) RETURNING id", [CHILD_B])).rows[0].id;
    alertB = (await pool.query("INSERT INTO alerts (child_id, session_id, type) VALUES ($1, $2, 'OUT_OF_AREA') RETURNING id", [CHILD_B, session])).rows[0].id;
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
      body: JSON.stringify({ email, password: "Clms-demo-2026" }),
    });
    return res.headers.get("set-cookie")!.split(";")[0]!;
  }

  // Express 5 keeps the routes in app.router; a mounted router's layer holds its own stack.
  type Layer = { route?: { path: string; methods: Record<string, boolean> }; handle: { stack?: Layer[] } };
  const routes = (stack: Layer[]): { method: string; path: string }[] =>
    stack.flatMap((layer) =>
      layer.route
        ? Object.keys(layer.route.methods).map((method) => ({ method: method.toUpperCase(), path: layer.route!.path }))
        : routes(layer.handle.stack ?? []),
    );

  it("answers 404 with one audit row on every :childId and :alertId route for another parent's child", async () => {
    const guarded = routes((app as unknown as { router: { stack: Layer[] } }).router.stack).filter((r) => /:childId|:alertId/.test(r.path));
    console.log(`IDOR routes: ${guarded.map((r) => `${r.method} ${r.path}`).join(", ")}`);
    expect(guarded.length).toBeGreaterThanOrEqual(9);
    for (const { method, path } of guarded) {
      const before = (await pool.query("SELECT max(id) AS id FROM audit_log")).rows[0].id ?? 0;
      const res = await fetch(base + path.replace(":childId", CHILD_B).replace(":alertId", alertB), {
        method,
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: method === "GET" ? undefined : "{}",
      });
      expect(res.status, `${method} ${path}`).toBe(404);
      const rows = (await pool.query("SELECT action, child_id FROM audit_log WHERE id > $1", [before])).rows;
      expect(rows, `${method} ${path}`).toEqual([{ action: "child.access_denied", child_id: CHILD_B }]);
    }
  });

  function handshake(cookie: string): Promise<string> {
    const socket = connect(base, { extraHeaders: { cookie, origin: LB1 }, transports: ["websocket"], reconnection: false });
    sockets.push(socket);
    return new Promise((resolve) => {
      socket.on("connect", () => resolve("connected"));
      socket.on("connect_error", (err) => resolve(err.message));
    });
  }

  it("refuses the 61st socket handshake of one account in a minute; another account still connects", async () => {
    await pool.query("TRUNCATE rate_limits");
    // The count lives in a fixed minute window: start the burst well before the window ends.
    const left = Number((await pool.query("SELECT 60 - extract(second FROM now()) AS s")).rows[0].s);
    if (left < 10) await new Promise((r) => setTimeout(r, left * 1000 + 200));
    const outcomes: string[] = [];
    for (let i = 0; i < 61; i++) outcomes.push(await handshake(cookieA));
    expect(outcomes.slice(0, 60)).toEqual(Array(60).fill("connected"));
    expect(outcomes[60]).toBe("RATE_LIMITED");
    expect(await handshake(cookieB)).toBe("connected");
  }, 30_000);
});
