import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.js";
import { freshDatabase, testDatabaseUrl } from "./test-db.js";

const CHECK = { code: "23514" };
const UNIQUE = { code: "23505" };
const FOREIGN_KEY = { code: "23503" };

describe.skipIf(!testDatabaseUrl)("schema constraints", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let client: pg.Client;
  const q = (sql: string, params: unknown[] = []) => client.query(sql, params);

  async function newChild(): Promise<string> {
    const parent = await q("INSERT INTO parents (email, password_hash) VALUES ($1, 'x') RETURNING id", [`${randomUUID()}@clms.test`]);
    const child = await q("INSERT INTO children (parent_id, name) VALUES ($1, 'Kid') RETURNING id", [parent.rows[0].id]);
    return child.rows[0].id;
  }

  const circle = (child: string, version: number, radius: number, lat = 10.77, lon = 106.66, active = false) =>
    q(
      "INSERT INTO areas (child_id, version, active, kind, center_lat, center_lon, radius_m) VALUES ($1, $2, $3, 'circle', $4, $5, $6) RETURNING id",
      [child, version, active, lat, lon, radius],
    );
  const quad = (child: string, version: number, lats: (number | null)[] | string, lons: number[]) =>
    q(
      "INSERT INTO areas (child_id, version, active, kind, quad_lat, quad_lon) VALUES ($1, $2, false, 'quad', $3, $4) RETURNING id",
      [child, version, lats, lons],
    );
  const openSession = async (child: string) =>
    (await q("INSERT INTO monitoring_sessions (child_id) VALUES ($1) RETURNING id", [child])).rows[0].id as string;
  const fix = async (child: string, lat = 10.77, lon = 106.66) =>
    (await q("INSERT INTO location_fixes (child_id, lat, lon, recorded_at) VALUES ($1, $2, $3, clock_timestamp()) RETURNING id", [child, lat, lon])).rows[0].id as string;
  const decision = (child: string, session: string, area: string | null, fixId: string | null, result: string, votes: (string | null)[]) =>
    q(
      `INSERT INTO decisions (child_id, session_id, area_id, fix_id, result, vote_a, vote_b, vote_c, latency_ms, lease_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 120, 1) RETURNING id`,
      [child, session, area, fixId, result, ...votes],
    );

  beforeAll(async () => {
    db = await freshDatabase();
    client = db.client;
    await migrate(client);
  });
  afterAll(() => db.drop());

  describe("areas", () => {
    it("accepts radius 10 m and 5000 m and rejects 5 m and 6000 m", async () => {
      const child = await newChild();
      await expect(circle(child, 1, 10)).resolves.toBeDefined();
      await expect(circle(child, 2, 5000)).resolves.toBeDefined();
      await expect(circle(child, 3, 5)).rejects.toMatchObject(CHECK);
      await expect(circle(child, 3, 6000)).rejects.toMatchObject(CHECK);
      await expect(circle(child, 3, Number.NaN)).rejects.toMatchObject(CHECK);
    });

    it("rejects a circle centre outside lat -90..90 or lon -180..180", async () => {
      const child = await newChild();
      await expect(circle(child, 1, 100, 91, 0)).rejects.toMatchObject(CHECK);
      await expect(circle(child, 1, 100, 0, 181)).rejects.toMatchObject(CHECK);
    });

    it("rejects an unknown kind and a circle without a radius", async () => {
      const child = await newChild();
      await expect(q("INSERT INTO areas (child_id, version, kind, center_lat, center_lon, radius_m) VALUES ($1, 1, 'polygon', 1, 1, 100)", [child])).rejects.toMatchObject(CHECK);
      await expect(q("INSERT INTO areas (child_id, version, kind, center_lat, center_lon) VALUES ($1, 1, 'circle', 1, 1)", [child])).rejects.toMatchObject(CHECK);
    });

    it("accepts a quad of exactly 4 valid points", async () => {
      const child = await newChild();
      await expect(quad(child, 1, [10, 10, 11, 11], [106, 107, 107, 106])).resolves.toBeDefined();
    });

    it("rejects a quad with 3 points, a missing point, a point out of range or no points", async () => {
      const child = await newChild();
      await expect(quad(child, 1, [10, 10, 11], [106, 107, 107])).rejects.toMatchObject(CHECK);
      await expect(quad(child, 1, [10, 10, 11, 11, 12], [106, 107, 107, 106, 106])).rejects.toMatchObject(CHECK);
      await expect(quad(child, 1, [10, null, 11, 11], [106, 107, 107, 106])).rejects.toMatchObject(CHECK);
      await expect(quad(child, 1, [10, 91, 11, 11], [106, 107, 107, 106])).rejects.toMatchObject(CHECK);
      await expect(q("INSERT INTO areas (child_id, version, kind) VALUES ($1, 1, 'quad')", [child])).rejects.toMatchObject(CHECK);
      await expect(quad(child, 1, "[0:3]={10,10,11,11}", [106, 107, 107, 106])).rejects.toMatchObject(CHECK);
    });

    it("keeps one active area and unique versions per child", async () => {
      const child = await newChild();
      await circle(child, 1, 100, 10, 106, true);
      await expect(circle(child, 2, 100, 10, 106, true)).rejects.toMatchObject(UNIQUE);
      await expect(circle(child, 1, 200)).rejects.toMatchObject(UNIQUE);
      await expect(circle(await newChild(), 1, 100, 10, 106, true)).resolves.toBeDefined();
    });
  });

  describe("monitoring_sessions", () => {
    it("allows one open session per child", async () => {
      const child = await newChild();
      const first = await openSession(child);
      await expect(openSession(child)).rejects.toMatchObject(UNIQUE);
      await q("UPDATE monitoring_sessions SET stopped_at = now() WHERE id = $1", [first]);
      await expect(openSession(child)).resolves.toBeDefined();
    });
  });

  describe("location_fixes", () => {
    it("rejects lat 91 and lon -181", async () => {
      const child = await newChild();
      await expect(fix(child, 91, 0)).rejects.toMatchObject(CHECK);
      await expect(fix(child, 0, -181)).rejects.toMatchObject(CHECK);
    });
  });

  describe("decisions", () => {
    let child: string, session: string, area: string, fixId: string;
    beforeAll(async () => {
      child = await newChild();
      session = await openSession(child);
      area = (await circle(child, 1, 100, 10.77, 106.66, true)).rows[0].id;
      fixId = await fix(child);
    });

    it("rejects a result outside INSIDE|OUTSIDE|UNKNOWN", async () => {
      await expect(decision(child, session, area, fixId, "MAYBE", ["INSIDE", "INSIDE", "INSIDE"])).rejects.toMatchObject(CHECK);
    });

    it("accepts INSIDE only with a fix, an area and 2 of 3 INSIDE votes", async () => {
      await expect(decision(child, session, area, fixId, "INSIDE", ["INSIDE", "TIMEOUT", "INSIDE"])).resolves.toBeDefined();
      await expect(decision(child, session, area, fixId, "INSIDE", ["INSIDE", "OUTSIDE", "TIMEOUT"])).rejects.toMatchObject(CHECK);
      await expect(decision(child, session, area, fixId, "INSIDE", ["INSIDE", null, null])).rejects.toMatchObject(CHECK);
      await expect(decision(child, session, area, null, "INSIDE", ["INSIDE", "INSIDE", "INSIDE"])).rejects.toMatchObject(CHECK);
      await expect(decision(child, session, null, fixId, "INSIDE", ["INSIDE", "INSIDE", "INSIDE"])).rejects.toMatchObject(CHECK);
    });

    it("accepts UNKNOWN without a fix or votes", async () => {
      await expect(decision(child, session, null, null, "UNKNOWN", [null, null, null])).resolves.toBeDefined();
    });

    it("rejects an area, session or fix that belongs to another child", async () => {
      const other = await newChild();
      const otherArea = (await circle(other, 1, 100)).rows[0].id;
      const otherSession = await openSession(other);
      const otherFix = await fix(other);
      const votes = ["OUTSIDE", "OUTSIDE", "OUTSIDE"];
      await expect(decision(child, session, otherArea, fixId, "OUTSIDE", votes)).rejects.toMatchObject(FOREIGN_KEY);
      await expect(decision(child, otherSession, area, fixId, "OUTSIDE", votes)).rejects.toMatchObject(FOREIGN_KEY);
      await expect(decision(child, session, area, otherFix, "OUTSIDE", votes)).rejects.toMatchObject(FOREIGN_KEY);
    });

    it("rejects an unknown vote and a negative latency", async () => {
      await expect(decision(child, session, area, fixId, "OUTSIDE", ["OUTSIDE", "OUTSIDE", "MAYBE"])).rejects.toMatchObject(CHECK);
      await expect(
        q("INSERT INTO decisions (child_id, session_id, result, latency_ms, lease_token) VALUES ($1, $2, 'UNKNOWN', -1, 1)", [child, session]),
      ).rejects.toMatchObject(CHECK);
    });
  });

  describe("alerts", () => {
    const alert = (child: string, session: string, type = "OUT_OF_AREA", status = "PENDING") =>
      q("INSERT INTO alerts (child_id, session_id, type, status) VALUES ($1, $2, $3, $4) RETURNING id", [child, session, type, status]);

    it("rejects an unknown type or status", async () => {
      const child = await newChild();
      const session = await openSession(child);
      await expect(alert(child, session, "LOW_BATTERY")).rejects.toMatchObject(CHECK);
      await expect(alert(child, session, "OUT_OF_AREA", "SENT")).rejects.toMatchObject(CHECK);
    });

    it("keeps one open episode per session and type, and frees it when closed or cancelled", async () => {
      const child = await newChild();
      const session = await openSession(child);
      const first = (await alert(child, session)).rows[0].id;
      await expect(alert(child, session)).rejects.toMatchObject(UNIQUE);
      await expect(alert(child, session, "SIGNAL_LOST")).resolves.toBeDefined();
      await q("UPDATE alerts SET status = 'ACKED', delivered_at = now(), acked_at = now(), closed_at = now() WHERE id = $1", [first]);
      const second = (await alert(child, session)).rows[0].id;
      await q("UPDATE alerts SET status = 'CANCELLED' WHERE id = $1", [second]);
      await expect(alert(child, session)).resolves.toBeDefined();
    });

    it("lets an open episode of a stopped session not block the next session", async () => {
      const child = await newChild();
      const first = await openSession(child);
      await q("UPDATE alerts SET status = 'ACKED', delivered_at = now(), acked_at = now() WHERE id = $1", [(await alert(child, first)).rows[0].id]);
      await q("UPDATE monitoring_sessions SET stopped_at = now() WHERE id = $1", [first]);
      const next = await openSession(child);
      await expect(alert(child, next)).resolves.toBeDefined();
      await expect(alert(child, next)).rejects.toMatchObject(UNIQUE);
    });

    it("rejects ACKED without acked_at, and DELIVERED or ACKED without delivered_at", async () => {
      const child = await newChild();
      const session = await openSession(child);
      const set = (fields: string) =>
        q(`INSERT INTO alerts (child_id, session_id, type, status, delivered_at, acked_at) VALUES ($1, $2, 'OUT_OF_AREA', ${fields})`, [child, session]);
      await expect(set("'ACKED', now(), NULL")).rejects.toMatchObject(CHECK);
      await expect(set("'ACKED', NULL, now()")).rejects.toMatchObject(CHECK);
      await expect(set("'DELIVERED', NULL, NULL")).rejects.toMatchObject(CHECK);
      await expect(set("'ACKED', now(), now()")).resolves.toBeDefined();
    });

    it("rejects a decision from another session of the same child", async () => {
      const child = await newChild();
      const old = await openSession(child);
      const oldDecision = (await decision(child, old, null, null, "UNKNOWN", [null, null, null])).rows[0].id;
      await q("UPDATE monitoring_sessions SET stopped_at = now() WHERE id = $1", [old]);
      const current = await openSession(child);
      await expect(
        q("INSERT INTO alerts (child_id, session_id, decision_id, type) VALUES ($1, $2, $3, 'MONITORING_FAULT')", [child, current, oldDecision]),
      ).rejects.toMatchObject(FOREIGN_KEY);
    });

    it("rejects a session of another child", async () => {
      const child = await newChild();
      const otherSession = await openSession(await newChild());
      await expect(alert(child, otherSession)).rejects.toMatchObject(FOREIGN_KEY);
    });
  });

  describe("ownership (F-9)", () => {
    it("rejects a child whose parent does not exist", async () => {
      await expect(q("INSERT INTO children (parent_id, name) VALUES ($1, 'Kid')", [randomUUID()])).rejects.toMatchObject(FOREIGN_KEY);
    });

    it("rejects a device that is already linked, and a second device for one child", async () => {
      const child = await newChild();
      await q("INSERT INTO devices (child_id, external_id) VALUES ($1, 'dev-1')", [child]);
      await expect(q("INSERT INTO devices (child_id, external_id) VALUES ($1, 'dev-1')", [await newChild()])).rejects.toMatchObject(UNIQUE);
      await expect(q("INSERT INTO devices (child_id, external_id) VALUES ($1, 'dev-2')", [child])).rejects.toMatchObject(UNIQUE);
    });

    it("rejects a second account with the same email in another case", async () => {
      await q("INSERT INTO parents (email, password_hash) VALUES ('Same@clms.test', 'x')");
      await expect(q("INSERT INTO parents (email, password_hash) VALUES ('same@CLMS.test', 'x')")).rejects.toMatchObject(UNIQUE);
    });

    it("deletes a parent's children and their data with the parent", async () => {
      const child = await newChild();
      await fix(child);
      await q("DELETE FROM parents WHERE id = (SELECT parent_id FROM children WHERE id = $1)", [child]);
      const { rows } = await q("SELECT count(*)::int AS n FROM location_fixes WHERE child_id = $1", [child]);
      expect(rows[0].n).toBe(0);
    });
  });

  describe("worker_leases", () => {
    it("issues a larger fencing token on every new lease", async () => {
      const lease = async (child: string) =>
        (await q("INSERT INTO worker_leases (child_id, worker_id, expires_at) VALUES ($1, 'worker-1', now() + interval '15 s') RETURNING token", [child])).rows[0].token;
      const first = BigInt(await lease(await newChild()));
      const second = BigInt(await lease(await newChild()));
      expect(second > first).toBe(true);
    });
  });
});
