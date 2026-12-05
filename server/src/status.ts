import type express from "express";
import type pg from "pg";
import type { ChildStatus } from "../../shared/src/api.ts";

type Reason = NonNullable<ChildStatus["reason"]>;

export function unknownReason(reason: string | null): Reason {
  if (reason?.startsWith("GPS_")) return "GPS_UNAVAILABLE";
  if (reason === "FIX_STALE") return "STALE_FIX";
  if (reason?.startsWith("FIX_")) return "INVALID_FIX";
  return "NO_MAJORITY";
}

// SAF-1: INSIDE/OUTSIDE only from a decision of the open session on the active area, with the fix and the decision
// both at most 60 s old. A decision made before an area save or a restart of monitoring checked another question.
export async function loadStatus(pool: pg.Pool, childId: string): Promise<ChildStatus> {
  const { rows } = await pool.query(
    `WITH s AS (SELECT id FROM monitoring_sessions WHERE child_id = $1 AND stopped_at IS NULL),
          a AS (SELECT id FROM areas WHERE child_id = $1 AND active)
     SELECT
       EXISTS (SELECT 1 FROM s) AS enabled,
       EXISTS (SELECT 1 FROM a) AS has_area,
       f.lat, f.lon, f.recorded_at,
       -- Rounded up, so 60.x s already counts as stale; greatest() clamps a phone clock slightly ahead to 0.
       ceil(extract(epoch FROM greatest(now(), f.recorded_at) - f.recorded_at))::int AS fix_age_s,
       d.result, d.reason, d.decided_at, d.decided_at >= now() - interval '60 seconds' AS decision_fresh
     FROM (SELECT 1) one
     LEFT JOIN LATERAL (SELECT lat, lon, recorded_at FROM location_fixes WHERE child_id = $1 ORDER BY recorded_at DESC LIMIT 1) f ON true
     LEFT JOIN LATERAL (
       SELECT result, reason, decided_at FROM decisions
       WHERE child_id = $1 AND session_id = (SELECT id FROM s) AND area_id = (SELECT id FROM a)
       ORDER BY decided_at DESC, id DESC LIMIT 1
     ) d ON true`,
    [childId],
  );
  const r = rows[0];
  const stale = r.fix_age_s === null || r.fix_age_s > 60;
  const reason: Reason | null = !r.enabled
    ? "MONITORING_OFF"
    : !r.has_area
      ? "NO_AREA"
      : r.result === "UNKNOWN"
        ? unknownReason(r.reason)
        : stale || !r.decision_fresh
          ? "STALE_FIX"
          : null;
  return {
    monitoring_enabled: r.enabled,
    decision: r.result === null ? null : reason ? "UNKNOWN" : r.result,
    decided_at: r.decided_at?.toISOString() ?? null,
    fix: r.lat === null ? null : { lat: r.lat, lon: r.lon },
    fix_recorded_at: r.recorded_at?.toISOString() ?? null,
    fix_age_s: r.fix_age_s,
    stale,
    reason,
  };
}

export function addStatusRoutes(router: express.Router, pool: pg.Pool): void {
  router.get("/children/:childId/status", async (_req, res) => {
    res.json(await loadStatus(pool, res.locals.child.id));
  });
}
