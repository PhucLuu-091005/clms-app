import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./index.js";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, testDatabaseUrl } from "./db/test-db.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const PASSWORD = "Clms-demo-2026";

describe.skipIf(!testDatabaseUrl)("AC1: ownership check and audit log", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let server: import("node:http").Server;
  let base: string;
  let cookieA: string;
  let parentA: string;
  let childA: string;
  let childB: string;

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    await seed(db.client);
    pool = new pg.Pool({ connectionString: db.url });
    server = await new Promise((resolve) => {
      const s = createApp(pool, SECRET).listen(0, "127.0.0.1", () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cookieA = await login("parent.a@clms.test");
    parentA = (await pool.query("SELECT id FROM parents WHERE email = 'parent.a@clms.test'")).rows[0].id;
    childA = (await pool.query("SELECT id FROM children WHERE name = 'Child A'")).rows[0].id;
    childB = (await pool.query("SELECT id FROM children WHERE name = 'Child B'")).rows[0].id;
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
  const asA = (method: string, path: string, body?: unknown) =>
    fetch(base + path, {
      method,
      headers: { cookie: cookieA, "x-forwarded-for": "203.0.113.7", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const auditRows = async () => (await pool.query("SELECT * FROM audit_log ORDER BY id")).rows;

  it("answers 404 and writes exactly one row for the child of another parent", async () => {
    const before = (await auditRows()).length;
    const res = await asA("GET", `/children/${childB}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "NOT_FOUND", message: "No such child" });
    const rows = (await auditRows()).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      parent_id: parentA,
      action: "child.access_denied",
      child_id: childB,
      ip: expect.any(String),
      detail: { method: "GET", path: `/children/${childB}` },
    });
  });

  it("logs the PUT device path too", async () => {
    const before = (await auditRows()).length;
    const res = await asA("PUT", `/children/${childB}/device`, { external_id: "dev-steal" });
    expect(res.status).toBe(404);
    const rows = (await auditRows()).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ child_id: childB, detail: { method: "PUT", path: `/children/${childB}/device` } });
  });

  it("stores the single-hop X-Forwarded-For value as the client address", async () => {
    await asA("GET", `/children/${childB}`);
    expect((await auditRows()).at(-1).ip).toBe("203.0.113.7");
  });

  it("logs an invalid id with a NULL child_id and the raw id in detail", async () => {
    const before = (await auditRows()).length;
    expect((await asA("GET", "/children/abc")).status).toBe(404);
    const long = "x".repeat(200);
    expect((await asA("GET", `/children/${long}`)).status).toBe(404);
    const rows = (await auditRows()).slice(before);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ child_id: null, detail: { raw_child_id: "abc" } });
    expect(rows[1]!.detail.raw_child_id).toBe("x".repeat(64));
  });

  it.each([
    ["%00", ""],
    [`${"x".repeat(63)}%F0%9F%98%80`, `${"x".repeat(63)}`],
  ])("cleans the raw id %s before the insert", async (raw, stored) => {
    const before = (await auditRows()).length;
    expect((await asA("GET", `/children/${raw}`)).status).toBe(404);
    const rows = (await auditRows()).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0].detail.raw_child_id.replace(/\uFFFD/g, "")).toBe(stored);
  });

  it("answers 500 when the audit insert fails", async () => {
    const broken = {
      query: (text: string, ...rest: unknown[]) =>
        text.includes("audit_log") ? Promise.reject(new Error("audit down")) : (pool.query as (...a: unknown[]) => Promise<unknown>)(text, ...rest),
    } as unknown as pg.Pool;
    const s = await new Promise<import("node:http").Server>((resolve) => {
      const srv = createApp(broken, SECRET).listen(0, "127.0.0.1", () => resolve(srv));
    });
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/children/${childB}`, { headers: { cookie: cookieA } });
    s.close();
    expect(res.status).toBe(500);
  });

  it("logs a well-formed id that does not exist", async () => {
    const before = (await auditRows()).length;
    const id = "00000000-0000-4000-8000-00000000ffff";
    expect((await asA("GET", `/children/${id}`)).status).toBe(404);
    expect((await auditRows()).slice(before)[0]).toMatchObject({ child_id: id });
  });

  it("writes no row for an own child", async () => {
    const before = (await auditRows()).length;
    expect((await asA("GET", `/children/${childA}`)).status).toBe(200);
    expect((await asA("PUT", `/children/${childA}/device`, { external_id: "dev-own" })).status).toBe(200);
    expect(await auditRows()).toHaveLength(before);
  });

  it("writes no row without a session", async () => {
    const before = (await auditRows()).length;
    expect((await fetch(`${base}/children/${childB}`)).status).toBe(401);
    expect(await auditRows()).toHaveLength(before);
  });
});
