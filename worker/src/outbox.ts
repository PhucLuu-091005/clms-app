import type pg from "pg";
import type { FaultEvent } from "./fault-manager.ts";
import type { Fix } from "./fix-validation.ts";
import type { Votes } from "./splitter.ts";
import type { Result } from "./voter.ts";

export interface DecisionWrite {
  childId: string;
  sessionId: string;
  areaId: string;
  workerId: string;
  token: string;
  fix: Fix | null;
  result: Result;
  votes: Votes | null;
  reason: string | null;
  alert: "MONITORING_FAULT" | null;
  latencyMs: number;
  events: FaultEvent[];
}

const OPEN_EPISODE = "ON CONFLICT (session_id, type) WHERE closed_at IS NULL AND status <> 'CANCELLED' DO NOTHING";

// D-2 episodes: OUTSIDE opens OUT_OF_AREA, a real decision ends a fault, INSIDE ends both; a plain UNKNOWN changes nothing.
const EPISODES = {
  OUTSIDE: { open: "OUT_OF_AREA", close: ["MONITORING_FAULT"] },
  INSIDE: { open: null, close: ["OUT_OF_AREA", "MONITORING_FAULT"] },
  FAULT: { open: "MONITORING_FAULT", close: [] },
};

async function insertFaults(client: pg.ClientBase, events: FaultEvent[], decisionId: string | null): Promise<void> {
  for (const e of events) {
    await client.query("INSERT INTO checker_faults (checker, kind, decision_id, detail) VALUES ($1, $2, $3, $4)", [
      e.checker,
      e.kind,
      decisionId,
      e.detail,
    ]);
  }
}

// The decision and its alert commit together (FT-10), so a crash after commit still leaves the alert to send.
// Returns the decision id, or null when the write is refused.
export async function writeDecision(client: pg.ClientBase, w: DecisionWrite): Promise<string | null> {
  await client.query("BEGIN");
  try {
    // Locked in this order by every writer; CM-62 stops a session with an UPDATE that waits for this lock.
    const session = await client.query("SELECT stopped_at FROM monitoring_sessions WHERE id = $1 FOR UPDATE", [w.sessionId]);
    const lease = await client.query(
      "SELECT worker_id, token, expires_at > now() AS live FROM worker_leases WHERE child_id = $1 FOR UPDATE",
      [w.childId],
    );
    const area = await client.query("SELECT active FROM areas WHERE id = $1 FOR UPDATE", [w.areaId]);
    const refusal =
      session.rows[0]?.stopped_at !== null ? "session stopped"
      : area.rows[0]?.active !== true ? "area not active"
      : lease.rows[0]?.worker_id !== w.workerId || lease.rows[0].token !== w.token || !lease.rows[0].live ? "lease lost"
      : null;
    if (refusal) {
      await client.query("ROLLBACK");
      console.warn(`decision refused for child ${w.childId}: ${refusal}`);
      // The checker faults happened whatever became of the decision.
      await insertFaults(client, w.events, null);
      return null;
    }

    let { result, reason, alert } = w;
    let fixId: string | null = null;
    if (w.fix) {
      const inserted = await client.query(
        `INSERT INTO location_fixes (child_id, lat, lon, recorded_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (child_id, recorded_at) DO NOTHING RETURNING id, lat, lon`,
        [w.childId, w.fix.lat, w.fix.lon, w.fix.recorded_at],
      );
      const stored =
        inserted.rows[0] ??
        (await client.query("SELECT id, lat, lon FROM location_fixes WHERE child_id = $1 AND recorded_at = $2", [w.childId, w.fix.recorded_at]))
          .rows[0];
      // SAF-1: the decision must point at the position the checkers saw, so a stored fix with other coordinates voids it.
      if (stored.lat === w.fix.lat && stored.lon === w.fix.lon) fixId = stored.id;
      else [result, reason, alert] = ["UNKNOWN", "FIX_CONFLICT", null];
    }
    const decision = await client.query(
      `INSERT INTO decisions (child_id, session_id, area_id, fix_id, result, vote_a, vote_b, vote_c, reason, latency_ms, lease_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [w.childId, w.sessionId, w.areaId, fixId, result, w.votes?.A, w.votes?.B, w.votes?.C, reason, Math.round(w.latencyMs), w.token],
    );
    const decisionId: string = decision.rows[0].id;

    const key = result !== "UNKNOWN" ? result : alert ? "FAULT" : null;
    const episode = key ? EPISODES[key] : undefined;
    if (episode?.close.length) {
      await client.query("UPDATE alerts SET closed_at = now() WHERE session_id = $1 AND type = ANY($2) AND closed_at IS NULL", [
        w.sessionId,
        episode.close,
      ]);
    }
    if (episode?.open) {
      await client.query(
        `INSERT INTO alerts (child_id, session_id, decision_id, type) VALUES ($1, $2, $3, $4) ${OPEN_EPISODE}`,
        [w.childId, w.sessionId, decisionId, episode.open],
      );
    }
    // SAF-2: only a stored fix restarts the 60 s clock; a new session counts from started_at, so it gets 60 s of grace.
    if (fixId) {
      await client.query("UPDATE alerts SET closed_at = now() WHERE session_id = $1 AND type = 'SIGNAL_LOST' AND closed_at IS NULL", [w.sessionId]);
    } else {
      await client.query(
        `INSERT INTO alerts (child_id, session_id, decision_id, type)
         SELECT $1, $2, $3, 'SIGNAL_LOST' FROM monitoring_sessions s WHERE s.id = $2
           AND greatest((SELECT max(recorded_at) FROM location_fixes WHERE child_id = $1), s.started_at) < now() - interval '60 seconds'
         ${OPEN_EPISODE}`,
        [w.childId, w.sessionId, decisionId],
      );
    }
    await insertFaults(client, w.events, decisionId);
    // Postgres delivers a NOTIFY only on COMMIT, so a refused or rolled-back decision pushes no status (D6-1).
    await client.query("SELECT pg_notify('child_status', $1)", [w.childId]);
    await client.query("COMMIT");
    return decisionId;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
