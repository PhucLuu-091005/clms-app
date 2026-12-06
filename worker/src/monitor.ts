import type pg from "pg";
import type { CheckArea, CheckPoint } from "../../shared/src/checker.ts";
import type { AreaDecision } from "./area-check.ts";
import { gateFix, type Fix } from "./fix-validation.ts";
import { writeDecision, type DecisionWrite } from "./outbox.ts";

// CM-54 §2.
export const CYCLE_MS = 5000;
const LEASE_S = 15;
// D9-2: the adapter itself answers within 600 ms; a hung first adapter plus the second still fits one cycle.
const ADAPTER_TIMEOUT_MS = 700;

export interface MonitorOptions {
  pool: pg.Pool;
  workerId: string;
  areaCheck: { check(point: CheckPoint, area: CheckArea): Promise<AreaDecision> };
  fetchFix: (deviceId: string) => Promise<unknown>;
  now?: () => number;
}

interface Watched {
  session_id: string;
  child_id: string;
  external_id: string;
  area_id: string;
  kind: "circle" | "quad";
  center_lat: number;
  center_lon: number;
  radius_m: number;
  quad_lat: number[];
  quad_lon: number[];
}

type Verdict = Pick<DecisionWrite, "fix" | "result" | "votes" | "reason" | "alert" | "events">;

const WATCHED = `
  SELECT s.id AS session_id, s.child_id, d.external_id, a.id AS area_id,
         a.kind, a.center_lat, a.center_lon, a.radius_m, a.quad_lat, a.quad_lon
  FROM monitoring_sessions s
  JOIN devices d ON d.child_id = s.child_id
  JOIN areas a ON a.child_id = s.child_id AND a.active
  WHERE s.stopped_at IS NULL`;

// Succeeds only on an expired lease or our own; a takeover takes the new token from the sequence (FT-2).
const ACQUIRE = `
  INSERT INTO worker_leases (child_id, worker_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => ${LEASE_S}))
  ON CONFLICT (child_id) DO UPDATE SET
    worker_id = EXCLUDED.worker_id,
    expires_at = EXCLUDED.expires_at,
    token = CASE WHEN worker_leases.worker_id = EXCLUDED.worker_id AND worker_leases.expires_at > now()
                 THEN worker_leases.token ELSE EXCLUDED.token END
  WHERE worker_leases.worker_id = EXCLUDED.worker_id OR worker_leases.expires_at <= now()
  RETURNING token`;

// Probe query (D9-1): watched children whose lease is free, so a takeover need not wait for the next 5 s tick.
const UNLEASED = `${WATCHED}
  AND NOT EXISTS (SELECT 1 FROM worker_leases l WHERE l.child_id = s.child_id AND l.expires_at > now())`;

// D10-9: SAF-2 counts 60 s from the last fix, so the probe checks its own children every 1 s instead of waiting up to
// one 5 s tick; the cycle it runs writes the SIGNAL_LOST, unless a fix came back. Same 60 s test as writeDecision.
const SIGNAL_DUE = `${WATCHED}
  AND EXISTS (SELECT 1 FROM worker_leases l WHERE l.child_id = s.child_id AND l.worker_id = $1 AND l.expires_at > now())
  AND greatest((SELECT max(recorded_at) FROM location_fixes f WHERE f.child_id = s.child_id), s.started_at) < now() - interval '60 seconds'
  AND NOT EXISTS (SELECT 1 FROM alerts al WHERE al.session_id = s.id AND al.type = 'SIGNAL_LOST' AND al.closed_at IS NULL AND al.status <> 'CANCELLED')`;

async function fetchFrom(baseUrl: string, deviceId: string): Promise<unknown> {
  const res = await fetch(`${baseUrl}/fix/${encodeURIComponent(deviceId)}`, {
    redirect: "error",
    signal: AbortSignal.timeout(ADAPTER_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`gps-adapter answered ${res.status}`);
  }
  return res.json();
}

// D9-2: stays on the last adapter that answered; on a failure tries the others in order within the same call.
export function adapterFetch(baseUrls: string[]) {
  let current = 0;
  return async (deviceId: string): Promise<unknown> => {
    let lastError: unknown;
    for (let i = 0; i < baseUrls.length; i++) {
      const index = (current + i) % baseUrls.length;
      try {
        const answer = await fetchFrom(baseUrls[index]!, deviceId);
        current = index;
        return answer;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  };
}

const toCheckArea = (w: Watched): CheckArea =>
  w.kind === "circle"
    ? { kind: "circle", center: { lat: w.center_lat, lon: w.center_lon }, radius_m: w.radius_m }
    : { kind: "quad", corners: w.quad_lat.map((lat, i) => ({ lat, lon: w.quad_lon[i]! })) as [CheckPoint, CheckPoint, CheckPoint, CheckPoint] };

export function createMonitor({ pool, workerId, areaCheck, fetchFix, now = Date.now }: MonitorOptions) {
  // Children whose cycle runs now in this worker, so the probe and the tick never decide one child twice at once.
  const busy = new Set<string>();

  async function decide(w: Watched): Promise<Verdict> {
    const last = await pool.query(
      "SELECT lat, lon, recorded_at FROM location_fixes WHERE child_id = $1 ORDER BY recorded_at DESC LIMIT 1",
      [w.child_id],
    );
    const row = last.rows[0];
    const previous: Fix | undefined = row && { device_id: w.external_id, lat: row.lat, lon: row.lon, recorded_at: row.recorded_at.toISOString() };
    const response = (await fetchFix(w.external_id)) as Parameters<typeof gateFix>[0];
    const gate = gateFix(response, { deviceId: w.external_id, now: now(), previous });
    if (!gate.ok) return { fix: null, result: "UNKNOWN", votes: null, reason: gate.decision.reason, alert: null, events: [] };
    const d = await areaCheck.check({ lat: gate.fix.lat, lon: gate.fix.lon }, toCheckArea(w));
    const fault = d.result === "UNKNOWN" ? d : null;
    return { fix: gate.fix, result: d.result, votes: d.votes, reason: fault?.reason ?? null, alert: fault?.alert ?? null, events: d.events };
  }

  async function cycle(w: Watched): Promise<void> {
    if (busy.has(w.child_id)) return;
    busy.add(w.child_id);
    try {
      await runCycle(w);
    } finally {
      busy.delete(w.child_id);
    }
  }

  async function runCycle(w: Watched): Promise<void> {
    const start = performance.now();
    const token: string | undefined = (await pool.query(ACQUIRE, [w.child_id, workerId])).rows[0]?.token;
    if (!token) return;
    let verdict: Verdict;
    try {
      verdict = await decide(w);
    } catch (err) {
      console.error(`monitor cycle for child ${w.child_id} failed:`, err);
      verdict = { fix: null, result: "UNKNOWN", votes: null, reason: "EXCEPTION", alert: "MONITORING_FAULT", events: [] };
    }
    const latencyMs = performance.now() - start;
    const client = await pool.connect();
    // A checked-out client has no pool listener; an unheard 'error' on a lost connection would kill the worker.
    // Removed before release: the pool reuses the client, so a kept listener would pile up every cycle.
    const onError = (err: Error) => console.error("decision client:", err.message);
    client.on("error", onError);
    let failure: Error | undefined;
    try {
      await writeDecision(client, { ...verdict, childId: w.child_id, sessionId: w.session_id, areaId: w.area_id, workerId, token, latencyMs });
    } catch (err) {
      failure = err as Error;
      throw err;
    } finally {
      client.off("error", onError);
      client.release(failure);
    }
  }

  async function runAll(query: string, params: unknown[] = []): Promise<void> {
    const { rows } = await pool.query<Watched>(query, params);
    for (const r of await Promise.allSettled(rows.map(cycle))) {
      if (r.status === "rejected") console.error("monitor cycle failed:", r.reason);
    }
  }

  return {
    async tick(): Promise<void> {
      await pool.query(
        "INSERT INTO heartbeats (component) VALUES ($1) ON CONFLICT (component) DO UPDATE SET beat_at = now()",
        [`worker:${workerId}`],
      );
      await runAll(WATCHED);
    },
    async probe(): Promise<void> {
      await runAll(UNLEASED);
      await runAll(SIGNAL_DUE, [workerId]);
    },
  };
}
