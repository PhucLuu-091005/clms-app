import type express from "express";
import type pg from "pg";
import type { Alert } from "../../shared/src/api.ts";
import { COLUMNS } from "./alert-push.ts";
import { fail } from "./auth.ts";
import type { Realtime } from "./realtime.ts";

// The child row first: a request behind a pending, unconfirmed write (B8 R7) waits and answers 503 instead of a 200
// that the pending write later makes wrong. NO KEY UPDATE, as in saveArea, so the FK checks of a decision do not block.
// Then the session, the lock order of writeDecision (session, lease, area), so a decision in flight
// either commits before the cancel or is refused: no PENDING alert is left in a stopped session.
async function setMonitoring(pool: pg.Pool, childId: string, enabled: boolean): Promise<Alert[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT 1 FROM children WHERE id = $1 FOR NO KEY UPDATE", [childId]);
    let rows: Alert[] = [];
    if (enabled) {
      await client.query("INSERT INTO monitoring_sessions (child_id) VALUES ($1) ON CONFLICT (child_id) WHERE stopped_at IS NULL DO NOTHING", [childId]);
    } else {
      const stopped = await client.query("UPDATE monitoring_sessions SET stopped_at = now() WHERE child_id = $1 AND stopped_at IS NULL RETURNING id", [
        childId,
      ]);
      if (stopped.rows[0]) {
        ({ rows } = await client.query<Alert>(
          `UPDATE alerts SET status = 'CANCELLED', closed_at = coalesce(closed_at, now())
           WHERE session_id = $1 AND status = 'PENDING' RETURNING ${COLUMNS}`,
          [stopped.rows[0].id],
        ));
      }
    }
    await client.query("COMMIT");
    client.release();
    return rows;
  } catch (err) {
    // No ROLLBACK: after a query timeout it would wait behind the hung COMMIT; closing the connection rolls back.
    client.release(true);
    throw err;
  }
}

export function addMonitoringRoutes(router: express.Router, pool: pg.Pool, realtime: Realtime): void {
  router.get("/children/:childId/monitoring", async (_req, res) => {
    const { rows } = await pool.query(
      "SELECT EXISTS (SELECT 1 FROM monitoring_sessions WHERE child_id = $1 AND stopped_at IS NULL) AS enabled",
      [res.locals.child.id],
    );
    res.json({ enabled: rows[0].enabled });
  });

  router.put("/children/:childId/monitoring", async (req, res) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== "boolean") return fail(res, 400, "VALIDATION", "enabled must be true or false", { field: "enabled" });
    const childId: string = res.locals.child.id;
    for (const alert of await setMonitoring(pool, childId, enabled)) await realtime.emitToChild(childId, "alert:updated", alert);
    await realtime.emitToChild(childId, "monitoring:changed", { child_id: childId, enabled });
    res.json({ enabled });
  });
}
