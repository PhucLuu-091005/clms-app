import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AreaDecision } from "./area-check.ts";
import { startLoop } from "./loop.ts";
import { adapterFetch, createMonitor } from "./monitor.ts";
import { CHILD, CENTRE, DEVICE, count, openMonitoring, testDatabaseUrl, workerDb } from "./test-db.ts";
import { hang, send, startStub } from "./test-stub.ts";

const agreed = (result: "INSIDE" | "OUTSIDE"): AreaDecision => ({ result, votes: { A: result, B: result, C: result }, events: [] });
const okFix = (ageMs = 1000, at = CENTRE) => ({
  status: "OK",
  fix: { device_id: DEVICE, ...at, recorded_at: new Date(Date.now() - ageMs).toISOString() },
  attempts: 1,
  elapsed_ms: 5,
});

describe.skipIf(!testDatabaseUrl)("createMonitor", () => {
  let db: Awaited<ReturnType<typeof workerDb>>;
  let pool: pg.Pool;
  let check: ReturnType<typeof vi.fn>;
  let fetchFix: ReturnType<typeof vi.fn>;
  const monitor = (workerId = "w1") => createMonitor({ pool, workerId, areaCheck: { check }, fetchFix });
  const decisions = async () =>
    (await pool.query("SELECT result, reason, latency_ms, fix_id IS NOT NULL AS has_fix FROM decisions ORDER BY id")).rows;
  const alerts = async () => (await pool.query("SELECT type, closed_at IS NOT NULL AS closed FROM alerts ORDER BY created_at")).rows;
  const token = async () => (await pool.query("SELECT worker_id, token FROM worker_leases")).rows[0];

  beforeAll(async () => {
    db = await workerDb();
    pool = db.pool;
  });
  afterAll(() => db.close());
  beforeEach(async () => {
    await openMonitoring(pool);
    check = vi.fn(async () => agreed("INSIDE"));
    fetchFix = vi.fn(async () => okFix());
  });

  it("decides INSIDE with latency_ms, beats its heartbeat and holds the lease", async () => {
    await monitor().tick();
    const [d] = await decisions();
    expect(d).toMatchObject({ result: "INSIDE", reason: null, has_fix: true });
    expect(d.latency_ms).toBeGreaterThanOrEqual(0);
    expect(d.latency_ms).toBeLessThan(1000);
    expect(fetchFix).toHaveBeenCalledWith(DEVICE);
    expect(check).toHaveBeenCalledWith(CENTRE, { kind: "circle", center: CENTRE, radius_m: 50 });
    expect(await token()).toMatchObject({ worker_id: "w1" });
    expect(await count(pool, "heartbeats WHERE component = 'worker:w1'")).toBe(1);
  });

  it("sends a quad area as four corners", async () => {
    await pool.query("UPDATE areas SET active = false");
    await pool.query(
      `INSERT INTO areas (child_id, version, kind, quad_lat, quad_lon)
       VALUES ($1, 2, 'quad', '{10.771,10.771,10.773,10.773}', '{106.659,106.661,106.661,106.659}')`,
      [CHILD],
    );
    await monitor().tick();
    expect(check.mock.calls[0]![1]).toEqual({
      kind: "quad",
      corners: [
        { lat: 10.771, lon: 106.659 },
        { lat: 10.771, lon: 106.661 },
        { lat: 10.773, lon: 106.661 },
        { lat: 10.773, lon: 106.659 },
      ],
    });
  });

  it("AC1: monitoring off (no open session) gives no decision", async () => {
    await pool.query("UPDATE monitoring_sessions SET stopped_at = now()");
    await monitor().tick();
    expect(await count(pool, "decisions")).toBe(0);
    expect(fetchFix).not.toHaveBeenCalled();
  });

  it("AC1: a child without an active area or a device gets no decision", async () => {
    await pool.query("UPDATE areas SET active = false");
    await monitor().tick();
    await pool.query("UPDATE areas SET active = true");
    const device = (await pool.query("DELETE FROM devices WHERE child_id = $1 RETURNING *", [CHILD])).rows[0];
    await monitor().tick();
    await pool.query("INSERT INTO devices (id, child_id, external_id) VALUES ($1, $2, $3)", [device.id, CHILD, DEVICE]);
    expect(await count(pool, "decisions")).toBe(0);
  });

  it("AC2: an exception in a cycle writes UNKNOWN EXCEPTION with a MONITORING_FAULT, and the next cycle decides", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    check.mockRejectedValueOnce(new Error("bug"));
    const m = monitor();
    await m.tick();
    await m.tick();
    error.mockRestore();
    expect((await decisions()).map((d) => [d.result, d.reason])).toEqual([
      ["UNKNOWN", "EXCEPTION"],
      ["INSIDE", null],
    ]);
    expect(await alerts()).toEqual([{ type: "MONITORING_FAULT", closed: true }]);
  });

  it("AC2: a GPS adapter that cannot be reached is an exception, never INSIDE", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchFix.mockRejectedValueOnce(new TypeError("fetch failed"));
    await monitor().tick();
    error.mockRestore();
    expect((await decisions()).map((d) => [d.result, d.reason])).toEqual([["UNKNOWN", "EXCEPTION"]]);
  });

  it.each([
    ["a GPS status other than OK", { status: "TIMEOUT", attempts: 2, elapsed_ms: 600 }, "GPS_TIMEOUT"],
    ["a fix older than 60 s", okFix(61_000), "FIX_STALE"],
    ["another device's fix", { ...okFix(), fix: { ...okFix().fix, device_id: "phone-child-b" } }, "FIX_DEVICE"],
    ["no body", null, "GPS_BAD_RESPONSE"],
  ])("SAF-1: %s gives UNKNOWN with the gate reason, no fix and no alert", async (_name, response, reason) => {
    fetchFix.mockResolvedValueOnce(response);
    await monitor().tick();
    expect(await decisions()).toEqual([expect.objectContaining({ result: "UNKNOWN", reason, has_fix: false })]);
    expect(check).not.toHaveBeenCalled();
    expect(await alerts()).toEqual([]);
  });

  it("SAF-1: the gate compares with the child's last stored fix", async () => {
    const m = monitor();
    await m.tick();
    fetchFix.mockResolvedValueOnce(okFix(5000));
    await m.tick();
    expect((await decisions()).map((d) => d.reason)).toEqual([null, "FIX_STALE"]);
  });

  it("CM-38 AC4/AC5: a stale fix for over 60 s opens one SIGNAL_LOST, a valid fix closes it", async () => {
    await pool.query("UPDATE monitoring_sessions SET started_at = now() - interval '5 minutes'");
    fetchFix.mockResolvedValue(okFix(61_000));
    const m = monitor();
    await m.tick();
    await m.tick();
    expect(await alerts()).toEqual([{ type: "SIGNAL_LOST", closed: false }]);
    fetchFix.mockResolvedValue(okFix());
    await m.tick();
    expect(await alerts()).toEqual([{ type: "SIGNAL_LOST", closed: true }]);
  });

  it("AC3: a renewal keeps the token; a child another worker holds is skipped", async () => {
    const m = monitor("w1");
    await m.tick();
    const first = await token();
    await m.tick();
    expect(await token()).toEqual(first);
    await monitor("w2").tick();
    expect(await token()).toEqual(first);
    expect(await count(pool, "decisions WHERE lease_token = $1", [first.token])).toBe(2);
    expect(await count(pool, "decisions")).toBe(2);
  });

  it("AC3: after the lease expires another worker takes over with a larger token", async () => {
    await monitor("w1").tick();
    const old = await token();
    await pool.query("UPDATE worker_leases SET expires_at = now() - interval '1 second'");
    await monitor("w2").tick();
    const taken = await token();
    expect(taken.worker_id).toBe("w2");
    expect(BigInt(taken.token)).toBeGreaterThan(BigInt(old.token));
  });

  it("AC3: a worker whose lease is taken over mid-cycle writes nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchFix.mockImplementationOnce(async () => {
      await pool.query("UPDATE worker_leases SET worker_id = 'w2', token = nextval('worker_lease_token_seq')");
      return okFix();
    });
    await monitor("w1").tick();
    warn.mockRestore();
    expect(await count(pool, "decisions")).toBe(0);
  });

  it("CM-34 AC5: monitoring turned off mid-cycle gives no decision and no alert", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    check.mockImplementationOnce(async () => {
      await pool.query("UPDATE monitoring_sessions SET stopped_at = now()");
      return agreed("OUTSIDE");
    });
    await monitor().tick();
    warn.mockRestore();
    expect(await count(pool, "decisions")).toBe(0);
    expect(await count(pool, "alerts")).toBe(0);
  });

  it("CM-34 AC6: outside for 10 cycles gives exactly 1 alert", async () => {
    check.mockImplementation(async () => agreed("OUTSIDE"));
    const m = monitor();
    for (let i = 0; i < 10; i++) {
      fetchFix.mockResolvedValueOnce(okFix(20_000 - i * 1000));
      await m.tick();
    }
    expect((await decisions()).filter((d) => d.result === "OUTSIDE")).toHaveLength(10);
    expect(await alerts()).toEqual([{ type: "OUT_OF_AREA", closed: false }]);
  });

  it("D4-1: a database connection lost in the middle of the write is logged, and the next tick decides", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM monitoring_sessions FOR UPDATE");
      const m = monitor();
      const tick = m.tick();
      const waiting = "pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
      await vi.waitFor(async () => expect(await count(pool, waiting)).toBe(1));
      await pool.query(`SELECT pg_terminate_backend(pid) FROM ${waiting}`);
      await tick;
      await blocker.query("ROLLBACK");
      await m.tick();
      await new Promise((r) => setImmediate(r));
      expect(uncaught).not.toHaveBeenCalled();
      expect(await count(pool, "decisions")).toBe(1);
    } finally {
      blocker.release();
      process.off("uncaughtException", uncaught);
      error.mockRestore();
    }
  });

  it("leaves no error listener behind on a pooled client after many ticks", async () => {
    const one = new pg.Pool({ connectionString: db.url, max: 1 });
    try {
      const m = createMonitor({ pool: one, workerId: "w1", areaCheck: { check }, fetchFix });
      for (let i = 0; i < 12; i++) {
        fetchFix.mockResolvedValueOnce(okFix(20_000 - i * 1000));
        await m.tick();
      }
      const client = await one.connect();
      const listeners = client.listenerCount("error");
      client.release();
      expect(listeners).toBe(0);
    } finally {
      await one.end();
    }
  });

  it("a failing database makes tick() reject, so the loop can log it and go on", async () => {
    const broken = { query: () => Promise.reject(new Error("db down")) } as unknown as pg.Pool;
    await expect(createMonitor({ pool: broken, workerId: "w1", areaCheck: { check }, fetchFix }).tick()).rejects.toThrow("db down");
  });

  it("D9-1: a probe takes an expired lease at once and decides; an OUTSIDE episode across the takeover gives one alert", async () => {
    check.mockImplementation(async () => agreed("OUTSIDE"));
    const w1 = monitor("w1");
    const w2 = monitor("w2");
    fetchFix.mockResolvedValueOnce(okFix(3000));
    await w1.tick();
    await w2.probe();
    expect(await count(pool, "decisions")).toBe(1);
    expect(fetchFix).toHaveBeenCalledTimes(1);
    const old = await token();
    await pool.query("UPDATE worker_leases SET expires_at = now()");
    fetchFix.mockResolvedValueOnce(okFix(2000));
    await w2.probe();
    const taken = await token();
    expect(taken.worker_id).toBe("w2");
    expect(BigInt(taken.token)).toBeGreaterThan(BigInt(old.token));
    expect(await count(pool, "decisions WHERE result = 'OUTSIDE'")).toBe(2);
    expect(await count(pool, "decisions WHERE lease_token = $1", [taken.token])).toBe(1);
    expect(await alerts()).toEqual([{ type: "OUT_OF_AREA", closed: false }]);
  });

  it("D9-1: the probe leaves a child alone while this worker's own cycle for it runs", async () => {
    let release!: () => void;
    fetchFix.mockImplementationOnce(() => new Promise((r) => (release = () => r(okFix()))));
    const m = monitor("w1");
    const tick = m.tick();
    await vi.waitFor(() => expect(fetchFix).toHaveBeenCalledTimes(1));
    await pool.query("UPDATE worker_leases SET expires_at = now()");
    await m.probe();
    expect(fetchFix).toHaveBeenCalledTimes(1);
    await pool.query("UPDATE worker_leases SET expires_at = now() + interval '15 seconds'");
    release();
    await tick;
    expect(await count(pool, "decisions")).toBe(1);
  });

  it("D9-1: after the lease holder stops, the other worker decides within one probe interval (1 s)", async () => {
    const w1 = monitor("w1");
    await w1.tick();
    const probe = startLoop(monitor("w2").probe, 1000);
    try {
      await new Promise((r) => setTimeout(r, 300));
      await pool.query("UPDATE worker_leases SET expires_at = now()");
      const stopped = performance.now();
      await vi.waitFor(async () => expect((await token()).worker_id).toBe("w2"), { timeout: 2000, interval: 50 });
      await vi.waitFor(async () => expect(await count(pool, "decisions")).toBe(2), { timeout: 2000, interval: 50 });
      expect(performance.now() - stopped).toBeLessThan(1300);
    } finally {
      await probe.stop();
    }
  });

  it("D9-1: two running workers never move a live lease, so one worker decides every cycle", async () => {
    const w1 = monitor("w1");
    const w2 = monitor("w2");
    const loops = [startLoop(w1.tick, 200)];
    await vi.waitFor(async () => expect(await count(pool, "decisions")).toBe(1), { timeout: 1000, interval: 20 });
    loops.push(startLoop(w2.tick, 200), startLoop(w2.probe, 50), startLoop(w1.probe, 50));
    try {
      await new Promise((r) => setTimeout(r, 1500));
    } finally {
      await Promise.all(loops.map((l) => l.stop()));
    }
    expect(await count(pool, "decisions")).toBeGreaterThanOrEqual(5);
    expect(await count(pool, "decisions WHERE lease_token <> $1", [(await token()).token])).toBe(0);
    expect((await token()).worker_id).toBe("w1");
  });

  it("D10-9: the 1 s probe opens SIGNAL_LOST as soon as its own child's last fix is 60 s old, not at the next tick", async () => {
    await pool.query("UPDATE monitoring_sessions SET started_at = now() - interval '5 minutes'");
    fetchFix.mockResolvedValue(okFix(58_000));
    const m = monitor("w1");
    await m.tick();
    await m.probe();
    expect(fetchFix).toHaveBeenCalledTimes(1);
    await pool.query("UPDATE location_fixes SET recorded_at = recorded_at - interval '3 seconds'");
    fetchFix.mockResolvedValue(okFix(61_000));
    await m.probe();
    expect(await alerts()).toEqual([{ type: "SIGNAL_LOST", closed: false }]);
    await m.probe();
    expect(fetchFix).toHaveBeenCalledTimes(2);
  });

  it("D10-9: the probe leaves a child without a fix for 60 s to the worker that holds its lease", async () => {
    await pool.query("UPDATE monitoring_sessions SET started_at = now() - interval '5 minutes'");
    fetchFix.mockResolvedValue(okFix(58_000));
    await monitor("w1").tick();
    await pool.query("UPDATE location_fixes SET recorded_at = recorded_at - interval '3 seconds'");
    const query = vi.spyOn(pool, "query");
    try {
      await monitor("w2").probe();
      // No lease attempt at all: the live lease of w1 would refuse it, but the probe must not even pick the child.
      expect(query.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO worker_leases"))).toEqual([]);
    } finally {
      query.mockRestore();
    }
    expect(fetchFix).toHaveBeenCalledTimes(1);
    expect(await alerts()).toEqual([]);
  });

  it("monitors the session of each child in the same tick", async () => {
    await pool.query("INSERT INTO areas (child_id, version, kind, center_lat, center_lon, radius_m) SELECT id, 1, 'circle', 10.77, 106.66, 50 FROM children WHERE id <> $1", [CHILD]);
    await pool.query("INSERT INTO monitoring_sessions (child_id) SELECT id FROM children WHERE id <> $1", [CHILD]);
    fetchFix.mockImplementation(async (id: string) => ({ ...okFix(), fix: { ...okFix().fix, device_id: id } }));
    await monitor().tick();
    expect(await count(pool, "decisions WHERE result = 'INSIDE'")).toBe(2);
  });
});

describe("adapterFetch", () => {
  it("GETs /fix/{deviceId} and refuses a redirect", async () => {
    const stub = await startStub(({ path }, res) =>
      path === "/fix/phone-child-a" ? send(res, 200, { status: "OK" }) : (res.writeHead(302, { location: "/fix/phone-child-a" }), res.end()),
    );
    try {
      expect(await adapterFetch([stub.url])(DEVICE)).toEqual({ status: "OK" });
      await expect(adapterFetch([stub.url])("other")).rejects.toThrow();
    } finally {
      await stub.close();
    }
  });

  it("throws on a non-200 answer", async () => {
    const stub = await startStub((_req, res) => send(res, 400, { error: "BAD_DEVICE_ID" }));
    try {
      await expect(adapterFetch([stub.url])(DEVICE)).rejects.toThrow("400");
    } finally {
      await stub.close();
    }
  });

  describe("D9-2: two adapters", () => {
    const stubs: Awaited<ReturnType<typeof startStub>>[] = [];
    const ok = (name: string) => (_req: unknown, res: import("node:http").ServerResponse) => send(res, 200, { status: "OK", from: name });
    const down = (_req: unknown, res: import("node:http").ServerResponse) => send(res, 503, { error: "DOWN" });
    let a: Awaited<ReturnType<typeof startStub>>;
    let b: Awaited<ReturnType<typeof startStub>>;
    beforeEach(async () => {
      a = await startStub(ok("a"));
      b = await startStub(ok("b"));
      stubs.push(a, b);
    });
    afterEach(async () => {
      await Promise.all(stubs.splice(0).map((s) => s.close()));
    });

    it("asks the first adapter while it answers, and never the second", async () => {
      const fetchFix = adapterFetch([a.url, b.url]);
      expect(await fetchFix(DEVICE)).toEqual({ status: "OK", from: "a" });
      expect(await fetchFix(DEVICE)).toEqual({ status: "OK", from: "a" });
      expect(b.hits).toEqual([]);
    });

    it("keeps an adapter's own answer with a non-OK GPS status (no failover on a 2xx)", async () => {
      a.handle = (_req, res) => send(res, 200, { status: "CIRCUIT_OPEN" });
      expect(await adapterFetch([a.url, b.url])(DEVICE)).toEqual({ status: "CIRCUIT_OPEN" });
      expect(b.hits).toEqual([]);
    });

    it("on a non-2xx tries the next adapter in the same call and keeps it", async () => {
      a.handle = down;
      const fetchFix = adapterFetch([a.url, b.url]);
      expect(await fetchFix(DEVICE)).toEqual({ status: "OK", from: "b" });
      a.handle = ok("a");
      expect(await fetchFix(DEVICE)).toEqual({ status: "OK", from: "b" });
      expect(a.hits).toHaveLength(1);
      b.handle = down;
      expect(await fetchFix(DEVICE)).toEqual({ status: "OK", from: "a" });
    });

    it("on a network error tries the next adapter", async () => {
      await a.close();
      expect(await adapterFetch([a.url, b.url])(DEVICE)).toEqual({ status: "OK", from: "b" });
    });

    it("a hung adapter costs at most 700 ms, so the second answers within one second", async () => {
      a.handle = hang;
      const started = performance.now();
      expect(await adapterFetch([a.url, b.url])(DEVICE)).toEqual({ status: "OK", from: "b" });
      const took = performance.now() - started;
      expect(took).toBeGreaterThanOrEqual(650);
      expect(took).toBeLessThan(1000);
    });

    it("throws when every adapter fails", async () => {
      a.handle = down;
      b.handle = down;
      await expect(adapterFetch([a.url, b.url])(DEVICE)).rejects.toThrow("503");
    });
  });
});
