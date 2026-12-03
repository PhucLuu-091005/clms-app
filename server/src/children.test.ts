import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./index.js";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, testDatabaseUrl } from "./db/test-db.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const PASSWORD = "Clms-demo-2026";
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe.skipIf(!testDatabaseUrl)("children API", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let server: import("node:http").Server;
  let base: string;
  let cookieA: string;
  let cookieB: string;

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
  function call(method: string, path: string, cookie?: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function addChild(cookie: string, name: string) {
    const res = await call("POST", "/children", cookie, { name });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; name: string; device_external_id: string | null };
  }
  const link = (cookie: string, childId: string, external_id: unknown) =>
    call("PUT", `/children/${childId}/device`, cookie, { external_id });

  describe("AC1: the child id is a random UUID", () => {
    it("creates children with distinct UUID v4 ids and no device", async () => {
      const a = await addChild(cookieA, "  Bé An  ");
      const b = await addChild(cookieA, "Bé Bình");
      expect(a).toEqual({ id: expect.stringMatching(V4), name: "Bé An", device_external_id: null });
      expect(b.id).toMatch(V4);
      expect(b.id).not.toBe(a.id);
    });

    it("ignores an id sent by the client", async () => {
      const id = "11111111-1111-4111-8111-111111111111";
      const res = await call("POST", "/children", cookieA, { name: "X", id });
      expect(res.status).toBe(201);
      const { id: made } = (await res.json()) as { id: string };
      expect(made).toMatch(V4);
      expect(made).not.toBe(id);
    });
  });

  describe("AC2: a device linked to another child answers 409", () => {
    it("rejects the device of a child of another parent", async () => {
      const res = await link(cookieB, (await addChild(cookieB, "B1")).id, "phone-child-a");
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "CONFLICT" });
    });

    it("rejects the device of another child of the same parent", async () => {
      const first = await addChild(cookieA, "A1");
      const second = await addChild(cookieA, "A2");
      expect((await link(cookieA, first.id, "dev-same-parent")).status).toBe(200);
      expect((await link(cookieA, second.id, "dev-same-parent")).status).toBe(409);
    });
  });

  describe("D60-3: relink", () => {
    it("is idempotent for the same device", async () => {
      const child = await addChild(cookieA, "Idem");
      expect((await link(cookieA, child.id, "dev-idem")).status).toBe(200);
      const res = await link(cookieA, child.id, "dev-idem");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: child.id, name: "Idem", device_external_id: "dev-idem" });
    });

    it("replaces the device and frees the old id", async () => {
      const child = await addChild(cookieA, "Swap");
      const other = await addChild(cookieA, "Other");
      await link(cookieA, child.id, "dev-old");
      const res = await link(cookieA, child.id, "dev-new");
      expect(((await res.json()) as { device_external_id: string }).device_external_id).toBe("dev-new");
      expect((await link(cookieA, other.id, "dev-old")).status).toBe(200);
    });
  });

  describe("D60-2: ownership", () => {
    it("answers 404 for the child of another parent and for an invalid id", async () => {
      const mine = await addChild(cookieA, "Mine");
      for (const [method, path] of [
        ["GET", `/children/${mine.id}`],
        ["PUT", `/children/${mine.id}/device`],
        ["GET", "/children/abc"],
        ["PUT", "/children/abc/device"],
        ["GET", "/children/00000000-0000-4000-8000-00000000ffff"],
      ] as const) {
        const res = await call(method, path, cookieB, method === "PUT" ? { external_id: "dev-steal" } : undefined);
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(await res.json()).toMatchObject({ code: "NOT_FOUND" });
      }
      const steal = await call("GET", "/children", cookieB);
      expect(((await steal.json()) as Array<{ id: string }>).map((c) => c.id)).not.toContain(mine.id);
    });

    it("returns an own child with GET /children/:id", async () => {
      const mine = await addChild(cookieA, "Get me");
      const res = await call("GET", `/children/${mine.id}`, cookieA);
      expect(await res.json()).toEqual(mine);
    });

    it("lists only the own children, the seed child with its device", async () => {
      const res = await call("GET", "/children", cookieB);
      const list = (await res.json()) as Array<{ name: string; device_external_id: string | null }>;
      expect(list).toContainEqual({ id: expect.any(String), name: "Child B", device_external_id: "phone-child-b" });
      expect(list.some((c) => c.name === "Child A")).toBe(false);
    });

    it("answers 401 without a cookie", async () => {
      expect((await call("GET", "/children")).status).toBe(401);
      expect((await call("PUT", "/children/abc/device")).status).toBe(401);
    });
  });

  describe("D60-4: validation", () => {
    it.each([
      [{}],
      [{ name: "" }],
      [{ name: "   " }],
      [{ name: 5 }],
      [{ name: "a".repeat(101) }],
      [{ name: "a\u0000b" }],
      [{ name: "a\nb" }],
    ])("rejects the child body %j", async (body) => {
      const res = await call("POST", "/children", cookieA, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "VALIDATION" });
    });

    it("accepts a name of 100 characters", async () => {
      expect((await call("POST", "/children", cookieA, { name: "a".repeat(100) })).status).toBe(201);
    });

    it.each([[""], ["  "], ["has space"], ["a/b"], ["a".repeat(65)], [7], [undefined]])(
      "rejects the external_id %j",
      async (external_id) => {
        const child = await addChild(cookieA, "Val");
        const res = await link(cookieA, child.id, external_id);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: "VALIDATION" });
      },
    );

    it("trims and accepts a 64 character external_id", async () => {
      const child = await addChild(cookieA, "Edge");
      const res = await link(cookieA, child.id, ` ${"A.b_-".repeat(10)}abcd `);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { device_external_id: string }).device_external_id).toBe("a.b_-".repeat(10) + "abcd");
    });

    it("treats device ids as case-insensitive", async () => {
      const first = await addChild(cookieA, "Case1");
      const second = await addChild(cookieB, "Case2");
      const res = await link(cookieA, first.id, "Dev-Case");
      expect(((await res.json()) as { device_external_id: string }).device_external_id).toBe("dev-case");
      expect((await link(cookieB, second.id, "dev-case")).status).toBe(409);
      expect((await link(cookieB, second.id, "DEV-CASE")).status).toBe(409);
    });

    it("checks ownership before validation", async () => {
      const mine = await addChild(cookieA, "Order");
      expect((await link(cookieB, mine.id, "bad id")).status).toBe(404);
    });
  });

  it("answers 503 when the database is down", async () => {
    const dead = new pg.Pool({ connectionString: "postgres://x:x@127.0.0.1:1/x", connectionTimeoutMillis: 300 });
    dead.on("error", () => {});
    const s = await new Promise<import("node:http").Server>((resolve) => {
      const srv = createApp(dead, SECRET).listen(0, "127.0.0.1", () => resolve(srv));
    });
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/children`, {
      method: "POST",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify({ name: "X" }),
    });
    s.close();
    await dead.end();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "DEGRADED" });
  });
});
