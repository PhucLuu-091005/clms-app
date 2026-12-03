import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { saveArea } from "../../server/src/areas.ts";
import { writeDecision, type DecisionWrite } from "./outbox.ts";
import { CHILD, CENTRE, DEVICE, count, openMonitoring, testDatabaseUrl, workerDb } from "./test-db.ts";

describe.skipIf(!testDatabaseUrl)("writeDecision", () => {
  let db: Awaited<ReturnType<typeof workerDb>>;
  let pool: pg.Pool;
  let base: DecisionWrite;
  let second = 0;

  beforeAll(async () => {
    db = await workerDb();
    pool = db.pool;
  });
  afterAll(() => db.close());
  beforeEach(async () => {
    const { sessionId, areaId } = await openMonitoring(pool);
    const lease = await pool.query(
      "INSERT INTO worker_leases (child_id, worker_id, expires_at) VALUES ($1, 'w1', now() + interval '15 seconds') RETURNING token",
      [CHILD],
    );
    base = {
      childId: CHILD,
      sessionId,
      areaId,
      workerId: "w1",
      token: lease.rows[0].token,
      fix: null,
      result: "UNKNOWN",
      votes: null,
      reason: "GPS_TIMEOUT",
      alert: null,
      latencyMs: 12,
      events: [],
    };
  });

  const fix = () => ({ device_id: DEVICE, ...CENTRE, recorded_at: new Date(Date.UTC(2026, 11, 3, 8, 0, second++)).toISOString() });
  const votes = (v: "INSIDE" | "OUTSIDE") => ({ A: v, B: v, C: v });
  const write = async (w: Partial<DecisionWrite>) => {
    const client = await pool.connect();
    try {
      return await writeDecision(client, { ...base, ...w });
    } finally {
      client.release();
    }
  };
  const outside = () => write({ fix: fix(), result: "OUTSIDE", votes: votes("OUTSIDE"), reason: null });
  const inside = () => write({ fix: fix(), result: "INSIDE", votes: votes("INSIDE"), reason: null });
  const alerts = async () =>
    (await pool.query("SELECT type, decision_id, closed_at IS NOT NULL AS closed, status FROM alerts ORDER BY created_at, type"))
      .rows;

  it("CM-33 AC3: writes the fix, the decision with latency_ms and lease token, and the check's faults with its id", async () => {
    const events = [{ checker: "B" as const, kind: "TIMEOUT" as const, detail: "1 in a row" }];
    const id = await write({ fix: fix(), result: "INSIDE", votes: { A: "INSIDE", B: "TIMEOUT", C: "INSIDE" }, reason: null, events });
    const { rows } = await pool.query("SELECT * FROM decisions");
    expect(rows).toEqual([
      expect.objectContaining({ id, result: "INSIDE", latency_ms: 12, lease_token: base.token, vote_b: "TIMEOUT", area_id: base.areaId }),
    ]);
    expect(rows[0].fix_id).not.toBeNull();
    expect((await pool.query("SELECT checker, kind, decision_id, detail FROM checker_faults")).rows).toEqual([
      { checker: "B", kind: "TIMEOUT", decision_id: id, detail: "1 in a row" },
    ]);
  });

  it("a gate reject is UNKNOWN with its reason, no fix and no alert", async () => {
    await write({});
    expect((await pool.query("SELECT result, reason, fix_id FROM decisions")).rows).toEqual([
      { result: "UNKNOWN", reason: "GPS_TIMEOUT", fix_id: null },
    ]);
    expect(await alerts()).toEqual([]);
  });

  it("the same fix twice reuses its row", async () => {
    const f = fix();
    await write({ fix: f, result: "INSIDE", votes: votes("INSIDE"), reason: null });
    await write({ fix: f, result: "INSIDE", votes: votes("INSIDE"), reason: null });
    expect(await count(pool, "location_fixes")).toBe(1);
    expect(await count(pool, "decisions WHERE fix_id IS NOT NULL")).toBe(2);
  });

  it("SAF-1: a fix with a stored timestamp but other coordinates gives UNKNOWN FIX_CONFLICT, no fix and no alert", async () => {
    const f = fix();
    await write({ fix: f, result: "INSIDE", votes: votes("INSIDE"), reason: null });
    await write({ fix: { ...f, lat: f.lat + 0.01 }, result: "OUTSIDE", votes: votes("OUTSIDE"), reason: null });
    expect((await pool.query("SELECT result, reason, fix_id FROM decisions ORDER BY id")).rows[1]).toEqual({
      result: "UNKNOWN",
      reason: "FIX_CONFLICT",
      fix_id: null,
    });
    expect(await count(pool, "location_fixes")).toBe(1);
    expect(await alerts()).toEqual([]);
  });

  it("CM-34 AC6: outside for 10 cycles gives exactly 1 alert; back inside closes it; leaving again gives a 2nd", async () => {
    const first = await outside();
    for (let i = 0; i < 9; i++) await outside();
    expect(await alerts()).toEqual([{ type: "OUT_OF_AREA", decision_id: first, closed: false, status: "PENDING" }]);
    await inside();
    expect(await alerts()).toEqual([{ type: "OUT_OF_AREA", decision_id: first, closed: true, status: "PENDING" }]);
    await outside();
    expect(await count(pool, "alerts WHERE type = 'OUT_OF_AREA'")).toBe(2);
  });

  it("D-2: UNKNOWN with an alert opens one MONITORING_FAULT, keeps OUT_OF_AREA open, and a decision closes the fault", async () => {
    await outside();
    await write({ reason: "NO_MAJORITY", alert: "MONITORING_FAULT" });
    await write({ reason: "NO_MAJORITY", alert: "MONITORING_FAULT" });
    await write({});
    expect((await alerts()).map((a) => [a.type, a.closed])).toEqual([
      ["OUT_OF_AREA", false],
      ["MONITORING_FAULT", false],
    ]);
    await outside();
    expect((await alerts()).map((a) => [a.type, a.closed])).toEqual([
      ["OUT_OF_AREA", false],
      ["MONITORING_FAULT", true],
    ]);
    await write({ reason: "EXCEPTION", alert: "MONITORING_FAULT" });
    await inside();
    expect(await count(pool, "alerts WHERE closed_at IS NULL")).toBe(0);
  });

  it("does not deadlock with a parent's area save that starts while the decision holds its locks", async () => {
    const client = await pool.connect();
    const query = client.query.bind(client);
    let save: Promise<unknown> | undefined;
    // Pauses writeDecision after its row locks, until saveArea waits for the area row.
    client.query = (async (sql: string, params?: unknown[]) => {
      if (!save && sql.includes("INSERT INTO location_fixes")) {
        save = saveArea(pool, CHILD, { kind: "circle", center: CENTRE, radius_m: 100 });
        await vi.waitFor(async () => expect(await count(pool, "pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).toBe(1));
      }
      return query(sql, params);
    }) as typeof client.query;
    try {
      expect(await writeDecision(client, { ...base, fix: fix(), result: "INSIDE", votes: votes("INSIDE"), reason: null })).not.toBeNull();
      await expect(save).resolves.toMatchObject({ config_version: 2 });
    } finally {
      client.release(true);
    }
  });

  describe("refuses the whole write", () => {
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    const nothingWritten = async () => {
      expect(await count(pool, "decisions")).toBe(0);
      expect(await count(pool, "location_fixes")).toBe(0);
      expect(await count(pool, "alerts")).toBe(0);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    };

    it("CM-34 AC5: on a stopped session", async () => {
      await pool.query("UPDATE monitoring_sessions SET stopped_at = now()");
      expect(await outside()).toBeNull();
      await nothingWritten();
    });

    it("but keeps the check's fault events with decision_id NULL", async () => {
      await pool.query("UPDATE monitoring_sessions SET stopped_at = now()");
      const events = [{ checker: "C" as const, kind: "TIMEOUT" as const, detail: "1 in a row" }];
      expect(await write({ fix: fix(), result: "INSIDE", votes: votes("INSIDE"), reason: null, events })).toBeNull();
      expect((await pool.query("SELECT checker, kind, decision_id FROM checker_faults")).rows).toEqual([
        { checker: "C", kind: "TIMEOUT", decision_id: null },
      ]);
      await nothingWritten();
    });

    it("on an inactive area", async () => {
      await pool.query("UPDATE areas SET active = false");
      expect(await outside()).toBeNull();
      await nothingWritten();
    });

    it("CM-33 AC3: on another fencing token (a takeover)", async () => {
      await pool.query("UPDATE worker_leases SET token = nextval('worker_lease_token_seq')");
      expect(await outside()).toBeNull();
      await nothingWritten();
    });

    it("on another worker's lease", async () => {
      await pool.query("UPDATE worker_leases SET worker_id = 'w2'");
      expect(await outside()).toBeNull();
      await nothingWritten();
    });

    it("on an expired lease", async () => {
      await pool.query("UPDATE worker_leases SET expires_at = now() - interval '1 second'");
      expect(await outside()).toBeNull();
      await nothingWritten();
    });
  });
});
