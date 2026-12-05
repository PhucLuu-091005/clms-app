import net, { type AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, createPool } from "./index.js";
import { cleanupRateLimits } from "./rate-limit.ts";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, testDatabaseUrl } from "./db/test-db.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const PASSWORD = "Clms-demo-2026";

// B7 QA: a paused database accepts TCP and never answers; the limiter must not spend the pool's connect timeout.
describe("rate limit against a database that hangs on connect", () => {
  it("lets the route answer 503 within its own budget", async () => {
    const sockets: net.Socket[] = [];
    const blackhole = net.createServer((s) => void sockets.push(s));
    await new Promise<void>((r) => blackhole.listen(0, "127.0.0.1", r));
    const pool = createPool(`postgres://x:x@127.0.0.1:${(blackhole.address() as AddressInfo).port}/x`);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await new Promise<import("node:http").Server>((resolve) => {
      const s = createApp(pool, SECRET).listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const token = jwt.sign({ sub: "00000000-0000-4000-8000-0000000000a1" }, SECRET, { algorithm: "HS256", expiresIn: 60 });
      const started = Date.now();
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/me`, { headers: { cookie: `clms_session=${token}` } });
      expect(res.status).toBe(503);
      // Route budget (2 s pool connect timeout) plus the limiter's 1 s; without the bound it takes 4 s.
      expect(Date.now() - started).toBeLessThan(3500);
    } finally {
      server.close();
      sockets.forEach((s) => s.destroy());
      blackhole.close();
      await pool.end().catch(() => {});
      logged.mockRestore();
    }
  });
});

describe.skipIf(!testDatabaseUrl)("rate limit (CM-61, D7-1)", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  const servers: import("node:http").Server[] = [];
  let one: string;
  let two: string;
  let cookieA: string;
  let cookieB: string;

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    await seed(db.client);
    pool = new pg.Pool({ connectionString: db.url });
    // Two app instances on one database stand for server-1 and server-2.
    [one = "", two = ""] = await Promise.all(
      [0, 1].map(
        () =>
          new Promise<string>((resolve) => {
            const s = createApp(pool, SECRET).listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
            servers.push(s);
          }),
      ),
    );
    cookieA = (await login(one, "parent.a@clms.test")).headers.get("set-cookie")!.split(";")[0]!;
    cookieB = (await login(one, "parent.b@clms.test")).headers.get("set-cookie")!.split(";")[0]!;
  });
  afterAll(async () => {
    servers.forEach((s) => s.close());
    await pool.end();
    await db.drop();
  });
  beforeEach(() => pool.query("TRUNCATE rate_limits"));

  function login(base: string, email: string, password = PASSWORD, ip?: string) {
    return fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(ip ? { "x-forwarded-for": ip } : {}) },
      body: JSON.stringify({ email, password }),
    });
  }
  const get = (base: string, path: string, headers: Record<string, string> = {}) => fetch(base + path, { headers });

  async function expectLimited(res: Response) {
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: "RATE_LIMITED" });
    const retry = Number(res.headers.get("retry-after"));
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(60);
  }

  it("the 6th login from one IP in a minute answers 429, wrong passwords count too", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await login(one, "parent.a@clms.test", i % 2 ? "Wrong-pass-1" : PASSWORD)).status).not.toBe(429);
    }
    await expectLimited(await login(one, "parent.a@clms.test"));
    // Another IP (one trusted proxy hop) keeps its own login count.
    expect((await login(one, "parent.a@clms.test", PASSWORD, "10.0.0.9")).status).toBe(200);
  });

  it("counts are shared by both servers", async () => {
    for (let i = 0; i < 5; i++) expect((await login(i % 2 ? two : one, "parent.a@clms.test")).status).toBe(200);
    await expectLimited(await login(two, "parent.a@clms.test"));
    await expectLimited(await login(one, "parent.a@clms.test"));
  });

  it("the 61st authenticated request of one account in a minute answers 429; other accounts are not affected", async () => {
    for (let i = 0; i < 60; i++) {
      const res = await get(i % 2 ? two : one, "/auth/me", { cookie: cookieA, "x-forwarded-for": `10.1.0.${i}` });
      expect(res.status).toBe(200);
    }
    await expectLimited(await get(one, "/children", { cookie: cookieA, "x-forwarded-for": "10.1.1.1" }));
    expect((await get(one, "/auth/me", { cookie: cookieB })).status).toBe(200);
  });

  it("the 121st request from one IP in a minute answers 429, public routes included; /health is exempt", async () => {
    for (let i = 0; i < 120; i++) expect((await get(i % 2 ? two : one, "/auth/me")).status).toBe(401);
    await expectLimited(await get(one, "/auth/me"));
    await expectLimited(await get(two, "/children", { cookie: cookieA }));
    expect((await get(one, "/auth/me", { "x-forwarded-for": "10.2.0.1" })).status).toBe(401);
    expect((await get(one, "/health")).status).toBe(200);
    expect((await pool.query("SELECT key FROM rate_limits WHERE key LIKE '%health%'")).rows).toEqual([]);
  });

  it("a new minute window resets the count", async () => {
    for (let i = 0; i < 5; i++) await login(one, "parent.a@clms.test");
    await expectLimited(await login(one, "parent.a@clms.test"));
    await pool.query("UPDATE rate_limits SET window_start = window_start - interval '1 minute'");
    expect((await login(one, "parent.a@clms.test")).status).toBe(200);
  });

  it("cleanup deletes windows older than 2 minutes and keeps the others", async () => {
    await pool.query(
      `INSERT INTO rate_limits (key, window_start, count) VALUES
         ('ip:old', date_trunc('minute', now()) - interval '3 minutes', 9),
         ('ip:recent', date_trunc('minute', now()) - interval '1 minute', 9),
         ('ip:now', date_trunc('minute', now()), 9)`,
    );
    await cleanupRateLimits(pool);
    expect((await pool.query("SELECT key FROM rate_limits ORDER BY key")).rows.map((r) => r.key)).toEqual(["ip:now", "ip:recent"]);
  });

  // Each case uses its own app: after an error the limiter skips the database for a while.
  async function freshApp() {
    const s = await new Promise<import("node:http").Server>((resolve) => {
      const srv = createApp(pool, SECRET).listen(0, "127.0.0.1", () => resolve(srv));
    });
    servers.push(s);
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  it("a database error in the limiter lets the request pass and is logged", async () => {
    const base = await freshApp();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await pool.query("ALTER TABLE rate_limits RENAME TO rate_limits_off");
    try {
      expect((await get(base, "/auth/me", { cookie: cookieA })).status).toBe(200);
      expect(logged).toHaveBeenCalledWith("rate limit:", expect.stringContaining("rate_limits"));
    } finally {
      await pool.query("ALTER TABLE rate_limits_off RENAME TO rate_limits");
      logged.mockRestore();
    }
  });

  // B7-R3: a hung database must not eat the client's 5 s budget before the route answers.
  it("a hung limiter query gives up after a short timeout, then the limiter skips the database for a while", async () => {
    const base = await freshApp();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const locker = new pg.Client({ connectionString: db.url });
    await locker.connect();
    await locker.query("BEGIN; LOCK TABLE rate_limits IN ACCESS EXCLUSIVE MODE");
    try {
      let started = Date.now();
      expect((await get(base, "/auth/me", { cookie: cookieA })).status).toBe(200);
      expect(Date.now() - started).toBeLessThan(1800);
      started = Date.now();
      for (let i = 0; i < 3; i++) expect((await get(base, "/auth/me", { cookie: cookieA })).status).toBe(200);
      expect(Date.now() - started).toBeLessThan(300);
      expect(logged.mock.calls.filter((c) => c[0] === "rate limit:")).toHaveLength(1);
    } finally {
      await locker.query("ROLLBACK");
      await locker.end();
      logged.mockRestore();
    }
  });
});
