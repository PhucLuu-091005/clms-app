import pg from "pg";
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

  describe("CM-38: Signal Lost", () => {
    const lost = async () =>
      (await pool.query("SELECT closed_at IS NOT NULL AS closed, decision_id FROM alerts WHERE type = 'SIGNAL_LOST' ORDER BY created_at")).rows;
    const ago = (s: number) => `now() - interval '${s} seconds'`;
    const startedAgo = (s: number) => pool.query(`UPDATE monitoring_sessions SET started_at = ${ago(s)}`);
    const lastFixAgo = (s: number) =>
      pool.query(`INSERT INTO location_fixes (child_id, lat, lon, recorded_at) VALUES ($1, 10, 106, ${ago(s)})`, [CHILD]);

    it("AC4: opens one alert when the last fix is older than 60 s", async () => {
      await startedAgo(300);
      await lastFixAgo(61);
      const id = await write({ reason: "FIX_STALE" });
      await write({ reason: "FIX_STALE" });
      expect(await lost()).toEqual([{ closed: false, decision_id: id }]);
      expect((await pool.query("SELECT reason FROM decisions ORDER BY id")).rows[0]).toEqual({ reason: "FIX_STALE" });
    });

    it("AC4: opens one alert when no fix ever came and the session is older than 60 s", async () => {
      await startedAgo(61);
      await write({ reason: "GPS_TIMEOUT" });
      expect(await lost()).toHaveLength(1);
    });

    it("does not open before 60 s, by the last fix or by the session start", async () => {
      await startedAgo(300);
      await lastFixAgo(59);
      await write({ reason: "FIX_STALE" });
      expect(await lost()).toEqual([]);
      await pool.query("TRUNCATE location_fixes CASCADE");
      await startedAgo(59);
      await write({ reason: "GPS_TIMEOUT" });
      expect(await lost()).toEqual([]);
    });

    it("a recent fix of an old session gives no alert even without a fix in this decision", async () => {
      await startedAgo(300);
      await lastFixAgo(5);
      await write({ reason: "GPS_TIMEOUT" });
      expect(await lost()).toEqual([]);
    });

    it("AC5: a decision with a stored fix closes the episode, and a later loss opens a new one", async () => {
      await startedAgo(300);
      await write({ reason: "GPS_TIMEOUT" });
      await outside();
      expect(await lost()).toEqual([expect.objectContaining({ closed: true })]);
      await pool.query("UPDATE location_fixes SET recorded_at = recorded_at - interval '1 day'");
      await write({ reason: "FIX_STALE" });
      expect(await lost()).toEqual([expect.objectContaining({ closed: true }), expect.objectContaining({ closed: false })]);
    });

    it("a FIX_CONFLICT decision stores no fix, so it does not close the episode", async () => {
      await startedAgo(300);
      await write({ reason: "GPS_TIMEOUT" });
      const f = { ...fix(), recorded_at: new Date(Date.now() - 120_000).toISOString() };
      await pool.query("INSERT INTO location_fixes (child_id, lat, lon, recorded_at) VALUES ($1, $2, $3, $4)", [CHILD, f.lat, f.lon, f.recorded_at]);
      await write({ fix: { ...f, lat: f.lat + 0.01 }, result: "OUTSIDE", votes: votes("OUTSIDE"), reason: null });
      expect((await pool.query("SELECT reason, fix_id FROM decisions ORDER BY id DESC LIMIT 1")).rows[0]).toEqual({ reason: "FIX_CONFLICT", fix_id: null });
      expect(await lost()).toEqual([expect.objectContaining({ closed: false })]);
    });

    it("a stored fix with an UNKNOWN NO_MAJORITY result closes the episode", async () => {
      await startedAgo(300);
      await write({ reason: "GPS_TIMEOUT" });
      await write({ fix: fix(), result: "UNKNOWN", reason: "NO_MAJORITY" });
      expect(await lost()).toEqual([expect.objectContaining({ closed: true })]);
    });

    it("AC6: a stopped session gets no alert", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await startedAgo(300);
      await pool.query("UPDATE monitoring_sessions SET stopped_at = now()");
      expect(await write({ reason: "FIX_STALE" })).toBeNull();
      warn.mockRestore();
      expect(await lost()).toEqual([]);
    });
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

  describe("D6-1: child_status notify", () => {
    let listener: pg.Client;
    const heard: string[] = [];
    beforeAll(async () => {
      listener = new pg.Client({ connectionString: db.url });
      await listener.connect();
      listener.on("notification", (n) => heard.push(n.payload ?? ""));
      await listener.query("LISTEN child_status");
    });
    afterAll(() => listener.end());
    beforeEach(() => void heard.splice(0));
    const settle = () => new Promise((r) => setTimeout(r, 100));

    it("a committed decision notifies once with the child id", async () => {
      await inside();
      await settle();
      expect(heard).toEqual([CHILD]);
    });

    it("a refused or failed write notifies nothing", async () => {
      // No votes for INSIDE breaks the SAF-1 check constraint, so the INSERT fails inside the transaction.
      await expect(write({ fix: fix(), result: "INSIDE", votes: null, reason: null })).rejects.toThrow();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await pool.query("UPDATE monitoring_sessions SET stopped_at = now()");
      expect(await inside()).toBeNull();
      warn.mockRestore();
      await settle();
      expect(heard).toEqual([]);
    });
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
