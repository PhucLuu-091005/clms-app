import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Alert, ApiError } from "../../shared/src/api.ts";
import { createApp } from "./index.js";
import { migrate, seed } from "./db/migrate.js";
import { freshDatabase, testDatabaseUrl } from "./db/test-db.js";
import { createRealtime } from "./realtime.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const CHILD_A = "00000000-0000-4000-8000-0000000000a2";
const CHILD_B = "00000000-0000-4000-8000-0000000000b2";

describe.skipIf(!testDatabaseUrl)("alerts API (CM-37, CM-68)", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let server: import("node:http").Server;
  let base: string;
  let cookieA: string;
  let session: string;
  const realtime = createRealtime(null as unknown as pg.Pool, SECRET);
  const emitted = vi.spyOn(realtime, "emitToChild").mockResolvedValue();

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    await seed(db.client);
    pool = new pg.Pool({ connectionString: db.url });
    server = await new Promise((resolve) => {
      const s = createApp(pool, SECRET, realtime).listen(0, "127.0.0.1", () => resolve(s));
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
  beforeEach(async () => {
    await pool.query("TRUNCATE alerts, monitoring_sessions, audit_log CASCADE");
    session = (await pool.query("INSERT INTO monitoring_sessions (child_id) VALUES ($1) RETURNING id", [CHILD_A])).rows[0].id;
    emitted.mockClear();
  });

  // closed_at set, so many alerts of one type can share the session (one open episode per type).
  async function alert(status = "PENDING", { child = CHILD_A, sessionId = session, ageS = 0, closed = false } = {}) {
    const delivered = status === "DELIVERED" || status === "ACKED" ? "now() - interval '5 seconds'" : "NULL";
    const acked = status === "ACKED" ? "now() - interval '2 seconds'" : "NULL";
    const { rows } = await pool.query(
      `INSERT INTO alerts (child_id, session_id, type, status, created_at, delivered_at, acked_at, closed_at)
       VALUES ($1, $2, 'OUT_OF_AREA', $3, now() - make_interval(secs => $4), ${delivered}, ${acked}, CASE WHEN $5 THEN now() END) RETURNING id`,
      [child, sessionId, status, ageS, closed],
    );
    return rows[0].id as string;
  }
  const row = async (id: string) =>
    (await pool.query("SELECT status, delivered_at, acked_at, closed_at FROM alerts WHERE id = $1", [id])).rows[0];
  const ack = (id: string, cookie: string | null = cookieA) =>
    fetch(`${base}/alerts/${id}/ack`, { method: "POST", headers: cookie ? { cookie } : {} });
  const audit = async () => (await pool.query("SELECT action, child_id, parent_id FROM audit_log ORDER BY id")).rows;

  describe("GET /children/:childId/alerts", () => {
    it("AC9: newest first, the contract columns only, at most 50", async () => {
      for (let i = 0; i < 52; i++) await alert(i % 2 ? "CANCELLED" : "ACKED", { ageS: i, closed: true });
      const res = await fetch(`${base}/children/${CHILD_A}/alerts`, { headers: { cookie: cookieA } });
      expect(res.status).toBe(200);
      const list = (await res.json()) as Array<Record<string, string>>;
      expect(list).toHaveLength(50);
      expect(Object.keys(list[0]!).sort()).toEqual(["acked_at", "child_id", "created_at", "delivered_at", "id", "status", "type"]);
      const times = list.map((a) => Date.parse(a.created_at!));
      expect(times).toEqual([...times].sort((a, b) => b - a));
      expect(list[1]!.status).toBe("CANCELLED");
    });

    it("DP-7: every PENDING or DELIVERED alert comes back, also behind 50 newer ones", async () => {
      const old = await alert("DELIVERED", { ageS: 1000 });
      for (let i = 0; i < 52; i++) await alert("CANCELLED", { ageS: i });
      const list = (await (await fetch(`${base}/children/${CHILD_A}/alerts`, { headers: { cookie: cookieA } })).json()) as Alert[];
      expect(list).toHaveLength(51);
      expect(list.at(-1)!.id).toBe(old);
    });

    it("SEC-1: 404 and one audit row for another parent's child", async () => {
      const res = await fetch(`${base}/children/${CHILD_B}/alerts`, { headers: { cookie: cookieA } });
      expect(res.status).toBe(404);
      expect(await audit()).toEqual([{ action: "child.access_denied", child_id: CHILD_B, parent_id: "00000000-0000-4000-8000-0000000000a1" }]);
    });
  });

  describe("POST /alerts/:alertId/ack", () => {
    it("AC7: PENDING becomes ACKED with delivered_at = acked_at, keeps the episode open, and emits alert:updated", async () => {
      const id = await alert("PENDING");
      const res = await ack(id);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Alert;
      expect(body).toMatchObject({ id, child_id: CHILD_A, type: "OUT_OF_AREA", status: "ACKED" });
      expect(body.acked_at).toBeTruthy();
      expect(body.delivered_at).toBe(body.acked_at);
      const stored = await row(id);
      expect(stored.status).toBe("ACKED");
      expect(stored.closed_at).toBeNull();
      expect(emitted).toHaveBeenCalledWith(CHILD_A, "alert:updated", expect.objectContaining({ id, status: "ACKED" }));
    });

    it("DELIVERED becomes ACKED and keeps its delivered_at", async () => {
      const id = await alert("DELIVERED");
      const before = await row(id);
      const body = (await (await ack(id)).json()) as Alert;
      expect(body.status).toBe("ACKED");
      expect(Date.parse(body.delivered_at!)).toBe(before.delivered_at.getTime());
    });

    it("ACKED again answers 200 unchanged and emits nothing", async () => {
      const id = await alert("ACKED");
      const before = await row(id);
      const res = await ack(id);
      expect(res.status).toBe(200);
      expect(Date.parse(((await res.json()) as Alert).acked_at!)).toBe(before.acked_at.getTime());
      expect(emitted).not.toHaveBeenCalled();
    });

    it("CANCELLED answers 409 CONFLICT and stays CANCELLED", async () => {
      const id = await alert("CANCELLED");
      const res = await ack(id);
      expect(res.status).toBe(409);
      expect(((await res.json()) as ApiError).code).toBe("CONFLICT");
      expect((await row(id)).status).toBe("CANCELLED");
      expect(emitted).not.toHaveBeenCalled();
    });

    it("SEC-1: another parent's alert answers 404, changes nothing and writes one audit row", async () => {
      const sessionB = (await pool.query("INSERT INTO monitoring_sessions (child_id) VALUES ($1) RETURNING id", [CHILD_B])).rows[0].id;
      const id = await alert("PENDING", { child: CHILD_B, sessionId: sessionB });
      const res = await ack(id);
      expect(res.status).toBe(404);
      expect(((await res.json()) as ApiError).code).toBe("NOT_FOUND");
      expect((await row(id)).status).toBe("PENDING");
      expect(await audit()).toEqual([{ action: "child.access_denied", child_id: CHILD_B, parent_id: "00000000-0000-4000-8000-0000000000a1" }]);
      expect(emitted).not.toHaveBeenCalled();
    });

    it.each([
      ["a missing alert", "11111111-1111-4111-8111-111111111111"],
      ["a malformed id", "not-a-uuid"],
    ])("SEC-1: %s answers 404 with one audit row", async (_name, id) => {
      const res = await ack(id);
      expect(res.status).toBe(404);
      expect(await audit()).toEqual([expect.objectContaining({ action: "child.access_denied", child_id: null })]);
    });

    it("401 without a session", async () => {
      const id = await alert("PENDING");
      expect((await ack(id, null)).status).toBe(401);
      expect((await row(id)).status).toBe("PENDING");
    });
  });
});
