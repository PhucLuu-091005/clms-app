import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./index.js";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, NO_LIMITS, testDatabaseUrl } from "./db/test-db.js";
import { R } from "./geometry.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const PASSWORD = "Clms-demo-2026";
const deg = (m: number) => ((m / R) * 180) / Math.PI;
const pt = (lat: number, lon: number) => ({ lat, lon });
const circle = (radius_m: unknown, center: unknown = pt(10.7721, 106.6602)) => ({ kind: "circle", center, radius_m });
const quad = (...corners: unknown[]) => ({ kind: "quad", corners });
const SQUARE = [pt(10.77, 106.65), pt(10.77, 106.67), pt(10.78, 106.67), pt(10.78, 106.65)];
const [A, B, C, D] = SQUARE;
const square = (m: number) => {
  const dlon = deg(m) / Math.cos((10.77 * Math.PI) / 180);
  return [pt(10.77, 106.66), pt(10.77, 106.66 + dlon), pt(10.77 + deg(m), 106.66 + dlon), pt(10.77 + deg(m), 106.66)];
};

describe.skipIf(!testDatabaseUrl)("area API", () => {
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
    pool = new pg.Pool({ connectionString: db.url, max: 20 });
    // pool.end() resolves before every socket closes, so DROP DATABASE WITH (FORCE) can still hit a closing client.
    pool.on("error", () => {});
    server = await new Promise((resolve) => {
      const s = createApp(pool, SECRET, undefined, { limits: NO_LIMITS }).listen(0, "127.0.0.1", () => resolve(s));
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
  function call(method: string, path: string, cookie?: string, body?: unknown, raw?: string) {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined || raw !== undefined) headers["content-type"] = "application/json";
    return fetch(base + path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  }
  async function addChild(cookie = cookieA) {
    const res = await call("POST", "/children", cookie, { name: "Area kid" });
    return ((await res.json()) as { id: string }).id;
  }
  const put = (childId: string, body: unknown, cookie = cookieA) => call("PUT", `/children/${childId}/area`, cookie, body);
  const get = (childId: string, cookie = cookieA) => call("GET", `/children/${childId}/area`, cookie);
  const rows = async (childId: string) =>
    (await pool.query("SELECT version, active FROM areas WHERE child_id = $1 ORDER BY version", [childId])).rows as Array<{
      version: number;
      active: boolean;
    }>;
  async function expect400(res: Response, field: string, reason: string) {
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "VALIDATION", details: { field, reason } });
  }

  describe("AC1: an invalid area answers 400 with a reason", () => {
    it.each([0, 9.99, 5000.01, 6000, -50])("rejects radius %d m", async (r) => {
      await expect400(await put(await addChild(), circle(r)), "radius_m", "RADIUS_RANGE");
    });

    it.each([10, 5000])("accepts radius %d m", async (r) => {
      const res = await put(await addChild(), circle(r));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ config_version: 1, area: circle(r) });
    });

    it("rejects the bow-tie quad", async () => {
      await expect400(await put(await addChild(), quad(A, C, B, D)), "corners", "QUAD_SELF_CROSSING");
    });

    it.each([
      ["clockwise", [D, C, B, A]],
      ["18 m x 18 m (324 m2)", square(18)],
      ["lat 85", [pt(85, 0), pt(85, 0.01), pt(84.999, 0.01), pt(84.999, 0)]],
      ["concave", [pt(10.7721, 106.6602), pt(10.7721, 106.66294636), pt(10.77299932, 106.66157318), pt(10.77479796, 106.6602)]],
    ])("accepts a %s simple quad", async (_name, corners) => {
      const res = await put(await addChild(), quad(...corners));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ config_version: 1, area: quad(...corners) });
    });

    it.each([
      ["duplicate corner", quad(A, A, C, D), "corners", "QUAD_DEGENERATE"],
      ["three collinear corners", quad(A, pt(10.77, 106.66), B, C), "corners", "QUAD_DEGENERATE"],
      ["3 corners", quad(A, B, C), "corners", "QUAD_CORNERS"],
      ["5 corners", quad(A, B, C, D, A), "corners", "QUAD_CORNERS"],
      ["corners not an array", { kind: "quad", corners: { 0: A } }, "corners", "QUAD_CORNERS"],
      ["6 km quad", quad(A, pt(10.77, 106.66), pt(10.77 + deg(6000), 106.66), pt(10.77 + deg(6000), 106.65)), "corners", "AREA_TOO_LARGE"],
      ["antimeridian quad", quad(pt(0, 179.99), pt(0, -179.99), pt(0.01, -179.99), pt(0.01, 179.99)), "corners", "AREA_TOO_LARGE"],
      ["corner lat as a string", quad(A, { lat: "10.77", lon: 106.67 }, C, D), "corners[1].lat", "NOT_FINITE"],
      ["corner not an object", quad(A, B, null, D), "corners[2].lat", "NOT_FINITE"],
      ["corner lon 200", quad(A, B, C, pt(10.78, 200)), "corners[3].lon", "COORD_RANGE"],
      ["lat 91", circle(100, pt(91, 106)), "center.lat", "COORD_RANGE"],
      ["centre above the map limit of 85", circle(100, pt(85.01, 0)), "center.lat", "COORD_RANGE"],
      ["corner below the map limit of -85", quad(pt(-85.5, 0), pt(-85.5, 0.001), pt(-85.49, 0.001), pt(-85.49, 0)), "corners[0].lat", "COORD_RANGE"],
      ["circle across the antimeridian", circle(5000, pt(0, 179.99)), "radius_m", "AREA_TOO_LARGE"],
      ["quad below 314 m2", quad(...square(17)), "corners", "AREA_TOO_SMALL"],
      ["lon -180.5", circle(100, pt(10, -180.5)), "center.lon", "COORD_RANGE"],
      ["radius as a string", circle("100"), "radius_m", "NOT_FINITE"],
      ["no radius", { kind: "circle", center: pt(10, 106) }, "radius_m", "NOT_FINITE"],
      ["no center", { kind: "circle", radius_m: 100 }, "center.lat", "NOT_FINITE"],
      ["unknown kind", { kind: "polygon", corners: SQUARE }, "kind", "KIND"],
      ["no kind", { center: pt(10, 106), radius_m: 100 }, "kind", "KIND"],
      ["an array body", [circle(100)], "kind", "KIND"],
      ["circle with corners", { ...circle(100), corners: SQUARE }, "kind", "KIND"],
      ["quad with a radius", { ...quad(A, B, C, D), radius_m: 100 }, "kind", "KIND"],
    ])("rejects a %s", async (_name, body, field, reason) => {
      const child = await addChild();
      await expect400(await put(child, body), field, reason);
      expect(await rows(child)).toEqual([]);
    });

    it("rejects a number that overflows to Infinity", async () => {
      const res = await call("PUT", `/children/${await addChild()}/area`, cookieA, undefined, '{"kind":"circle","center":{"lat":10,"lon":106},"radius_m":1e999}');
      await expect400(res, "radius_m", "NOT_FINITE");
    });

    it("ignores unknown properties", async () => {
      const res = await put(await addChild(), { ...circle(100), color: "red", center: { ...pt(10, 106), alt: 5 } });
      expect(await res.json()).toEqual({ config_version: 1, area: circle(100, pt(10, 106)) });
    });

    it("keeps the saved area when a later save is invalid", async () => {
      const child = await addChild();
      await put(child, circle(100));
      await expect400(await put(child, circle(0)), "radius_m", "RADIUS_RANGE");
      expect(await (await get(child)).json()).toEqual({ config_version: 1, area: circle(100) });
    });
  });

  describe("AC2: every save adds 1 to config_version", () => {
    it("answers version 0 and no area before the first save", async () => {
      const res = await get(await addChild());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ config_version: 0, area: null });
    });

    it("saves versions 1, 2, 3 and keeps one active row", async () => {
      const child = await addChild();
      const saved = [circle(100), quad(A, B, C, D), circle(250)];
      for (const [i, area] of saved.entries()) {
        expect(await (await put(child, area)).json()).toEqual({ config_version: i + 1, area });
      }
      expect(await (await get(child)).json()).toEqual({ config_version: 3, area: circle(250) });
      expect(await rows(child)).toEqual([
        { version: 1, active: false },
        { version: 2, active: false },
        { version: 3, active: true },
      ]);
    });

    it("gives 10 parallel saves distinct consecutive versions and one active row", async () => {
      const child = await addChild();
      const res = await Promise.all(Array.from({ length: 10 }, (_, i) => put(child, circle(100 + i))));
      const versions = await Promise.all(res.map(async (r) => ((await r.json()) as { config_version: number }).config_version));
      expect(versions.sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect((await rows(child)).filter((r) => r.active)).toEqual([{ version: 10, active: true }]);
    });

    it("counts versions per child", async () => {
      const [first, second] = [await addChild(), await addChild()];
      await put(first, circle(100));
      await put(first, circle(100));
      expect(((await (await put(second, circle(100))).json()) as { config_version: number }).config_version).toBe(1);
    });
  });

  describe("D20-6: ownership", () => {
    it("answers 404 for another parent's child, writes an audit row and saves nothing", async () => {
      const child = await addChild(cookieA);
      const before = await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE child_id = $1", [child]);
      for (const res of [await get(child, cookieB), await put(child, circle(100), cookieB), await put(child, circle(0), cookieB)]) {
        expect(res.status).toBe(404);
        expect(await res.json()).toMatchObject({ code: "NOT_FOUND" });
      }
      const after = await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE child_id = $1 AND action = 'child.access_denied'", [
        child,
      ]);
      expect(after.rows[0].n - before.rows[0].n).toBe(3);
      expect(await rows(child)).toEqual([]);
    });

    it("answers 401 without a cookie", async () => {
      const child = await addChild();
      expect((await get(child, "")).status).toBe(401);
      expect((await put(child, circle(100), "")).status).toBe(401);
    });
  });

  it("answers 503 when the database is down and saves nothing", async () => {
    const child = await addChild();
    const dead = new pg.Pool({ connectionString: "postgres://x:x@127.0.0.1:1/x", connectionTimeoutMillis: 300 });
    dead.on("error", () => {});
    const s = await new Promise<import("node:http").Server>((resolve) => {
      const srv = createApp(dead, SECRET).listen(0, "127.0.0.1", () => resolve(srv));
    });
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/children/${child}/area`;
    const res = await fetch(url, {
      method: "PUT",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify(circle(100)),
    });
    s.close();
    await dead.end();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "DEGRADED" });
    expect(await rows(child)).toEqual([]);
  });

  // B8 D8-4: with both replicas down a COMMIT waits for ever; the answer must still come within 3 s.
  it("a COMMIT that does not answer gives 503 DEGRADED within 3 s and does not say nothing changed", async () => {
    const child = await addChild();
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
    const s = await new Promise<import("node:http").Server>((resolve) => {
      const srv = createApp(hangingCommit, SECRET, undefined, { limits: NO_LIMITS }).listen(0, "127.0.0.1", () => resolve(srv));
    });
    const started = performance.now();
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/children/${child}/area`, {
      method: "PUT",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify(circle(200)),
    });
    const elapsed = performance.now() - started;
    s.close();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: "DEGRADED", message: "The database did not confirm the change. Reload to see the current state." });
    expect(elapsed).toBeLessThan(3000);
  });

  it("rolls back the whole save when the database drops in the middle", async () => {
    const child = await addChild();
    await put(child, circle(100));
    const dropsOnInsert = {
      query: pool.query.bind(pool),
      connect: async () => {
        const c = new pg.Client({ connectionString: db.url });
        await c.connect();
        const query = c.query.bind(c) as (text: string, values?: unknown[]) => Promise<unknown>;
        return Object.assign(c, {
          query: (text: string, values?: unknown[]) =>
            text.trimStart().startsWith("INSERT")
              ? Promise.reject(Object.assign(new Error("connection lost"), { code: "08006" }))
              : query(text, values),
          release: () => void c.end(),
        });
      },
    } as unknown as pg.Pool;
    const s = await new Promise<import("node:http").Server>((resolve) => {
      const srv = createApp(dropsOnInsert, SECRET, undefined, { limits: NO_LIMITS }).listen(0, "127.0.0.1", () => resolve(srv));
    });
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/children/${child}/area`, {
      method: "PUT",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify(circle(200)),
    });
    s.close();
    expect(res.status).toBe(503);
    expect(await rows(child)).toEqual([{ version: 1, active: true }]);
  });
});
