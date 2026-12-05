import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./index.js";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, testDatabaseUrl } from "./db/test-db.js";
import { createRealtime } from "./realtime.js";
import type { ChildStatus } from "../../shared/src/api.ts";
import { unknownReason } from "./status.ts";

const SECRET = "test-secret-test-secret-test-secret-0123";
const CHILD_B = "00000000-0000-4000-8000-0000000000b2";

describe("unknownReason (D6-2 map)", () => {
  it.each([
    ["GPS_TIMEOUT", "GPS_UNAVAILABLE"],
    ["GPS_CIRCUIT_OPEN", "GPS_UNAVAILABLE"],
    ["GPS_BAD_RESPONSE", "GPS_UNAVAILABLE"],
    ["FIX_STALE", "STALE_FIX"],
    ["FIX_JUMP", "INVALID_FIX"],
    ["FIX_CONFLICT", "INVALID_FIX"],
    ["NO_MAJORITY", "NO_MAJORITY"],
    ["EXCEPTION", "NO_MAJORITY"],
    [null, "NO_MAJORITY"],
  ])("%s -> %s", (raw, mapped) => {
    expect(unknownReason(raw)).toBe(mapped);
  });
});

describe.skipIf(!testDatabaseUrl)("GET /children/:childId/status (CM-36, SAF-1)", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let server: import("node:http").Server;
  let base: string;
  let cookieA: string;

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    await seed(db.client);
    pool = new pg.Pool({ connectionString: db.url });
    server = await new Promise((resolve) => {
      const s = createApp(pool, SECRET, createRealtime(pool, SECRET)).listen(0, "127.0.0.1", () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "parent.a@clms.test", password: "Clms-demo-2026" }),
    });
    cookieA = res.headers.get("set-cookie")!.split(";")[0]!;
  });
  afterAll(async () => {
    server.close();
    await pool.end();
    await db.drop();
  });

  const get = async (childId: string, cookie = cookieA) => fetch(`${base}/children/${childId}/status`, { headers: { cookie } });

  type Setup = { monitoring?: boolean; area?: boolean; fixAge?: number | null; result?: string | null; reason?: string | null; decidedAge?: number };
  async function child({ monitoring = true, area = true, fixAge = 3, result = "INSIDE", reason = null, decidedAge = 1 }: Setup = {}) {
    const { rows } = await pool.query("INSERT INTO children (parent_id, name) VALUES ('00000000-0000-4000-8000-0000000000a1', 'S') RETURNING id");
    const id: string = rows[0].id;
    const session = await pool.query(
      "INSERT INTO monitoring_sessions (child_id, started_at, stopped_at) VALUES ($1, now() - interval '1 hour', CASE WHEN $2 THEN NULL ELSE now() END) RETURNING id",
      [id, monitoring],
    );
    const areaRow = await pool.query(
      "INSERT INTO areas (child_id, version, kind, center_lat, center_lon, radius_m, active) VALUES ($1, 1, 'circle', 10.77, 106.66, 50, $2) RETURNING id",
      [id, area],
    );
    const fix =
      fixAge === null
        ? null
        : (
            await pool.query(
              "INSERT INTO location_fixes (child_id, lat, lon, recorded_at) VALUES ($1, 10.7721, 106.6602, now() - make_interval(secs => $2)) RETURNING id",
              [id, fixAge],
            )
          ).rows[0].id;
    if (result) {
      const vote = result === "UNKNOWN" ? null : result;
      await pool.query(
        `INSERT INTO decisions (child_id, session_id, area_id, fix_id, result, vote_a, vote_b, vote_c, reason, latency_ms, lease_token, decided_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $6, $7, 1, 1, now() - make_interval(secs => $8))`,
        [id, session.rows[0].id, areaRow.rows[0].id, fix, result, vote, reason, decidedAge],
      );
    }
    return id;
  }
  const status = async (setup: Setup) => {
    const res = await get(await child(setup));
    expect(res.status).toBe(200);
    return (await res.json()) as ChildStatus;
  };

  it("AC4: monitoring on, an active area, a fresh fix and a fresh decision give the decision", async () => {
    const s = await status({});
    expect(s).toEqual({
      monitoring_enabled: true,
      decision: "INSIDE",
      decided_at: expect.any(String),
      fix: { lat: 10.7721, lon: 106.6602 },
      fix_recorded_at: expect.any(String),
      fix_age_s: expect.any(Number),
      stale: false,
      reason: null,
    });
    expect(s.fix_age_s).toBeGreaterThanOrEqual(3);
    expect(s.fix_age_s).toBeLessThanOrEqual(5);
    expect((await status({ result: "OUTSIDE" })).decision).toBe("OUTSIDE");
  });

  it("before the first decision: decision null and the first true reason", async () => {
    expect(await status({ monitoring: false, fixAge: null, result: null })).toEqual({
      monitoring_enabled: false,
      decision: null,
      decided_at: null,
      fix: null,
      fix_recorded_at: null,
      fix_age_s: null,
      stale: true,
      reason: "MONITORING_OFF",
    });
    expect(await status({ fixAge: null, result: null })).toMatchObject({ decision: null, stale: true, reason: "STALE_FIX" });
  });

  it.each([
    ["monitoring off", { monitoring: false }, "MONITORING_OFF"],
    ["no active area", { area: false }, "NO_AREA"],
    ["monitoring off wins over no area", { monitoring: false, area: false }, "MONITORING_OFF"],
    ["a fix older than 60 s", { fixAge: 61 }, "STALE_FIX"],
    ["a decision older than 60 s", { decidedAge: 61 }, "STALE_FIX"],
  ])("SAF-1: %s never gives INSIDE", async (_name, setup, reason) => {
    const s = await status(setup);
    expect(["INSIDE", "OUTSIDE"]).not.toContain(s.decision);
    expect(s.reason).toBe(reason);
  });

  it("SAF-1: a decision of an area that is no longer active does not count", async () => {
    const id = await child();
    expect(((await (await get(id)).json()) as ChildStatus).decision).toBe("INSIDE");
    await pool.query("UPDATE areas SET active = false WHERE child_id = $1", [id]);
    await pool.query("INSERT INTO areas (child_id, version, kind, center_lat, center_lon, radius_m) VALUES ($1, 2, 'circle', 11, 107, 50)", [id]);
    expect(await (await get(id)).json()).toMatchObject({ decision: null, decided_at: null, reason: "STALE_FIX" });
  });

  it("SAF-1: a decision of a stopped session does not count after off and on within 60 s", async () => {
    const id = await child();
    await pool.query("UPDATE monitoring_sessions SET stopped_at = now() WHERE child_id = $1", [id]);
    await pool.query("INSERT INTO monitoring_sessions (child_id) VALUES ($1)", [id]);
    expect(await (await get(id)).json()).toMatchObject({ monitoring_enabled: true, decision: null, decided_at: null, reason: "STALE_FIX" });
  });

  it("rounds the fix age up, so a fix of 60.x s is stale", async () => {
    expect(await status({ fixAge: 59 })).toMatchObject({ stale: false, decision: "INSIDE", fix_age_s: 60 });
    const s = await status({ fixAge: 60 });
    expect(s).toMatchObject({ stale: true, decision: "UNKNOWN", reason: "STALE_FIX" });
    expect(s.fix_age_s).toBeGreaterThanOrEqual(61);
    expect(await status({ fixAge: -5 })).toMatchObject({ stale: false, fix_age_s: 0 });
  });

  it("an UNKNOWN decision gives its mapped reason before STALE_FIX", async () => {
    expect(await status({ result: "UNKNOWN", reason: "GPS_TIMEOUT", fixAge: 120 })).toMatchObject({
      decision: "UNKNOWN",
      reason: "GPS_UNAVAILABLE",
      stale: true,
    });
    expect(await status({ result: "UNKNOWN", reason: "FIX_JUMP" })).toMatchObject({ decision: "UNKNOWN", reason: "INVALID_FIX" });
  });

  it("SEC-1: 404 and one audit row for another parent's child, 401 without a session", async () => {
    await pool.query("TRUNCATE audit_log");
    expect((await get(CHILD_B)).status).toBe(404);
    expect((await pool.query("SELECT action, child_id FROM audit_log")).rows).toEqual([{ action: "child.access_denied", child_id: CHILD_B }]);
    expect((await fetch(`${base}/children/${CHILD_B}/status`)).status).toBe(401);
  });
});
