import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./index.js";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, NO_LIMITS, testDatabaseUrl } from "./db/test-db.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const SEED = { email: "parent.a@clms.test", password: "Clms-demo-2026" };
const SEED_ID = "00000000-0000-4000-8000-0000000000a1";

// Bound to 127.0.0.1, not "::": on macOS another process can hold 127.0.0.1 on the same port and answer instead.
function listen(pool: pg.Pool): Promise<import("node:http").Server> {
  return new Promise((resolve) => {
    const server = createApp(pool, SECRET, undefined, { limits: NO_LIMITS }).listen(0, "127.0.0.1", () => resolve(server));
  });
}

describe.skipIf(!testDatabaseUrl)("auth API", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let server: import("node:http").Server;
  let base: string;

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    await seed(db.client);
    pool = new pg.Pool({ connectionString: db.url });
    server = await listen(pool);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.close();
    await pool.end();
    await db.drop();
  });

  function call(method: string, path: string, opts: { body?: unknown; raw?: string; cookie?: string } = {}) {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined || opts.raw !== undefined) headers["content-type"] = "application/json";
    if (opts.cookie) headers.cookie = opts.cookie;
    return fetch(base + path, { method, headers, body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)) });
  }
  const sessionOf = (res: Response) => res.headers.get("set-cookie")!.split(";")[0]!;
  const tokenCookie = (payload: object, secret = SECRET) => `clms_session=${jwt.sign(payload, secret)}`;

  describe("AC1: a call without a valid session answers 401", () => {
    const protectedRoutes: Array<[string, string]> = [
      ["GET", "/auth/me"],
      ["POST", "/auth/logout"],
      ["GET", "/children"],
      ["POST", "/children"],
      ["GET", "/route-added-by-a-later-story"],
    ];

    it.each(protectedRoutes)("%s %s without a cookie", async (method, path) => {
      const res = await call(method, path);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ code: "UNAUTHORIZED", message: expect.any(String) });
    });

    it.each([
      ["forged (other secret)", tokenCookie({ sub: SEED_ID }, "another-secret-another-secret-another-1")],
      ["expired", tokenCookie({ sub: SEED_ID, exp: Math.floor(Date.now() / 1000) - 10 })],
      ["unsigned (alg none)", `clms_session=${jwt.sign({ sub: SEED_ID }, "", { algorithm: "none" })}`],
      ["garbage", "clms_session=not-a-jwt"],
    ])("GET /auth/me with a %s token", async (_label, cookie) => {
      const res = await call("GET", "/auth/me", { cookie });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("GET /auth/me with a signed token whose sub is not a UUID", async () => {
      const res = await call("GET", "/auth/me", { cookie: tokenCookie({ sub: "abc" }) });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("answers 401 before parsing the body of a protected route", async () => {
      const res = await call("POST", "/children", { raw: "{bad" });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("leaves /health open", async () => {
      expect((await call("GET", "/health")).status).toBe(200);
    });
  });

  describe("login, me, logout", () => {
    it("logs in the seed parent and sets a hardened session cookie", async () => {
      const res = await call("POST", "/auth/login", { body: SEED });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: SEED_ID, email: SEED.email });
      const setCookie = res.headers.get("set-cookie")!;
      expect(setCookie).toMatch(/^clms_session=[^;]+;/);
      expect(setCookie).toContain("Max-Age=28800");
      expect(setCookie).toContain("Path=/");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("Secure");
      expect(setCookie).toContain("SameSite=Strict");
      const token = sessionOf(res).slice("clms_session=".length);
      const claims = jwt.verify(token, SECRET, { algorithms: ["HS256"] }) as jwt.JwtPayload;
      expect(claims.sub).toBe(SEED_ID);
      expect(claims.exp! - claims.iat!).toBe(8 * 3600);
    });

    it("accepts the email in another case and with spaces", async () => {
      const res = await call("POST", "/auth/login", { body: { ...SEED, email: "  Parent.A@CLMS.test " } });
      expect(res.status).toBe(200);
    });

    it("answers the same 401 for an unknown email and a wrong password", async () => {
      const wrong = await call("POST", "/auth/login", { body: { ...SEED, password: "Wrong-pass-1" } });
      const unknown = await call("POST", "/auth/login", { body: { email: "nobody@clms.test", password: SEED.password } });
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      const body = await wrong.json();
      expect(body).toMatchObject({ code: "UNAUTHORIZED" });
      expect(await unknown.json()).toEqual(body);
      expect(wrong.headers.get("set-cookie")).toBeNull();
    });

    it("me returns the parent without the password hash", async () => {
      const cookie = sessionOf(await call("POST", "/auth/login", { body: SEED }));
      const res = await call("GET", "/auth/me", { cookie });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ id: SEED_ID, email: SEED.email });
      expect(text).not.toContain("$2");
    });

    it("me answers 401 for a valid token of a deleted parent", async () => {
      const cookie = tokenCookie({ sub: "00000000-0000-4000-8000-00000000dead" });
      expect((await call("GET", "/auth/me", { cookie })).status).toBe(401);
    });

    it("logout answers 204 and clears the cookie", async () => {
      const cookie = sessionOf(await call("POST", "/auth/login", { body: SEED }));
      const res = await call("POST", "/auth/logout", { cookie });
      expect(res.status).toBe(204);
      const setCookie = res.headers.get("set-cookie")!;
      expect(setCookie).toMatch(/^clms_session=;/);
      expect(setCookie).toContain("Max-Age=0");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
    });

    it.each([
      ["a bad email", { email: "not-an-email", password: "Clms-demo-2026" }],
      ["a missing password", { email: SEED.email }],
      ["a non-string password", { email: SEED.email, password: 12345678 }],
      ["a 7-char password", { email: SEED.email, password: "1234567" }],
    ])("login with %s answers 400 VALIDATION", async (_label, body) => {
      const res = await call("POST", "/auth/login", { body });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ code: "VALIDATION", message: expect.any(String) });
    });

    it("answers a JSON 404 NOT_FOUND for an unknown route with a session", async () => {
      const cookie = sessionOf(await call("POST", "/auth/login", { body: SEED }));
      const res = await call("GET", "/nope", { cookie });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: "NOT_FOUND", message: expect.any(String) });
    });

    it("answers 400 VALIDATION for a body over the size limit", async () => {
      const res = await call("POST", "/auth/login", { body: { ...SEED, pad: "x".repeat(200_000) } });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "VALIDATION" });
    });

    it.each(["/auth/login", "/auth/register"])("%s rejects a long dotted email fast (no ReDoS)", async (path) => {
      const started = performance.now();
      const res = await call("POST", path, { body: { email: `a@${".".repeat(90_000)}@`, password: "Fresh-pass-2026" } });
      expect(performance.now() - started).toBeLessThan(100);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "VALIDATION" });
    });

    it("login with malformed JSON answers 400 VALIDATION", async () => {
      const res = await call("POST", "/auth/login", { raw: "{bad" });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "VALIDATION" });
    });
  });

  describe("AC2: register", () => {
    const fresh = { email: "New.Parent@clms.test", password: "Fresh-pass-2026" };

    it("creates the parent, answers 201 with a session, and stores only a bcrypt hash", async () => {
      const res = await call("POST", "/auth/register", { body: fresh });
      expect(res.status).toBe(201);
      const text = await res.text();
      expect(text).not.toContain("$2");
      const parent = JSON.parse(text);
      expect(parent).toEqual({ id: expect.any(String), email: "new.parent@clms.test" });
      expect(res.headers.get("set-cookie")).toMatch(/^clms_session=[^;]+;.*HttpOnly; Secure; SameSite=Strict/);

      const me = await call("GET", "/auth/me", { cookie: sessionOf(res) });
      expect(await me.json()).toEqual(parent);

      const { rows } = await db.client.query("SELECT password_hash FROM parents WHERE id = $1", [parent.id]);
      expect(rows[0].password_hash).toMatch(/^\$2[aby]\$10\$/);
      expect(rows[0].password_hash).not.toContain(fresh.password);
      expect(await bcrypt.compare(fresh.password, rows[0].password_hash)).toBe(true);

      expect((await call("POST", "/auth/login", { body: fresh })).status).toBe(200);
    });

    it.each([
      ["the same email", "new.parent@clms.test"],
      ["the email in another case", "NEW.PARENT@CLMS.TEST"],
      ["a seed email", SEED.email],
    ])("answers 409 CONFLICT for %s", async (_label, email) => {
      const res = await call("POST", "/auth/register", { body: { email, password: "Other-pass-2026" } });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ code: "CONFLICT", message: expect.any(String) });
      expect(res.headers.get("set-cookie")).toBeNull();
    });

    it.each([
      ["a bad email", { email: "a@b", password: "Fresh-pass-2026" }],
      ["a 7-char password", { email: "v1@clms.test", password: "1234567" }],
      ["a 73-char password", { email: "v2@clms.test", password: "x".repeat(73) }],
      ["a password over 72 UTF-8 bytes", { email: "v4@clms.test", password: "é".repeat(36) + "AAAAAAAA" }],
      ["a missing email", { password: "Fresh-pass-2026" }],
      ["a missing password", { email: "v3@clms.test" }],
      ["an array body", [1, 2]],
    ])("answers 400 VALIDATION for %s", async (_label, body) => {
      const res = await call("POST", "/auth/register", { body });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ code: "VALIDATION", message: expect.any(String) });
    });

    it("accepts a 72-char password", async () => {
      const res = await call("POST", "/auth/register", { body: { email: "long@clms.test", password: "x".repeat(72) } });
      expect(res.status).toBe(201);
    });

    it("answers 400 VALIDATION for malformed JSON", async () => {
      const res = await call("POST", "/auth/register", { raw: "{bad" });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "VALIDATION" });
    });
  });
});

describe("error mapping", () => {
  async function loginWith(pool: unknown) {
    const server = await listen(pool as pg.Pool);
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(SEED),
      });
      return { status: res.status, text: await res.text() };
    } finally {
      server.close();
    }
  }
  const throwing = (err: unknown) => ({ query: async () => Promise.reject(err) });
  const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });

  // D8-4: a write that the database received but did not answer may have committed on the primary.
  const UNCHANGED = "The database is unavailable. Nothing changed.";
  const UNCONFIRMED = "The database did not confirm the change. Reload to see the current state.";
  it.each([
    ["connection refused", withCode("connect ECONNREFUSED 10.0.0.1:5432", "ECONNREFUSED"), UNCHANGED],
    ["pool connect timeout", new Error("timeout exceeded when trying to connect"), UNCHANGED],
    ["connect timeout", new Error("Connection terminated due to connection timeout"), UNCHANGED],
    ["query timeout", new Error("Query read timeout"), UNCONFIRMED],
    ["connection lost", new Error("Connection terminated unexpectedly"), UNCONFIRMED],
    ["admin shutdown", withCode("terminating connection due to administrator command", "57P01"), UNCONFIRMED],
    ["crash shutdown", withCode("terminating connection due to crash of another server process", "57P02"), UNCONFIRMED],
    ["read-only replica", withCode("cannot execute INSERT in a read-only transaction", "25006"), UNCHANGED],
  ])("answers 503 DEGRADED when the database is unavailable (%s)", async (_label, err, message) => {
    const { status, text } = await loginWith(throwing(err));
    expect(status).toBe(503);
    expect(JSON.parse(text)).toEqual({ code: "DEGRADED", message });
  });

  it.each([
    ["a programming bug", new TypeError("secret-internal-detail")],
    ["a SQL error", withCode("secret-internal-detail", "22P02")],
  ])("answers a generic 500 INTERNAL for %s", async (_label, err) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { status, text } = await loginWith(throwing(err));
    expect(status).toBe(500);
    expect(JSON.parse(text)).toEqual({ code: "INTERNAL", message: expect.any(String) });
    expect(text).not.toContain("secret-internal-detail");
  });

  it("answers 503 DEGRADED through a real pool to an unreachable database", async () => {
    const pool = new pg.Pool({ connectionString: "postgres://x:x@127.0.0.1:1/x", connectionTimeoutMillis: 1000 });
    try {
      expect((await loginWith(pool)).status).toBe(503);
    } finally {
      await pool.end();
    }
  });
});

describe("startup", () => {
  const indexTs = fileURLToPath(new URL("./index.ts", import.meta.url));
  function start(jwtSecret: string | undefined) {
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: "postgres://x:x@127.0.0.1:1/x", PORT: "0" };
    if (jwtSecret === undefined) delete env.JWT_SECRET;
    else env.JWT_SECRET = jwtSecret;
    const child = spawn(process.execPath, [indexTs], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    return new Promise<{ code: number | null; stderr: string }>((resolve) =>
      child.once("exit", (code) => resolve({ code, stderr })),
    );
  }

  it.each([
    ["missing", undefined],
    ["shorter than 32 chars", "x".repeat(31)],
  ])("refuses to start when JWT_SECRET is %s", async (_label, secret) => {
    const { code, stderr } = await start(secret);
    expect(code).not.toBe(0);
    expect(stderr).toContain("JWT_SECRET");
  });
});
