import type express from "express";
import type pg from "pg";
import type { Alert } from "../../shared/src/api.ts";
import { COLUMNS } from "./alert-push.ts";
import { UUID, fail } from "./auth.ts";
import { ownedChild } from "./ownership.ts";
import type { Realtime } from "./realtime.ts";

export function addAlertRoutes(router: express.Router, pool: pg.Pool, realtime: Realtime): void {
  router.get("/children/:childId/alerts", async (_req, res) => {
    // DP-7: an open alert must reach the banner after a refresh even when 50 newer alerts came after it.
    const { rows } = await pool.query(
      `SELECT ${COLUMNS} FROM alerts
       WHERE child_id = $1 AND (status IN ('PENDING', 'DELIVERED')
         OR id IN (SELECT id FROM alerts WHERE child_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50))
       ORDER BY created_at DESC, id DESC`,
      [res.locals.child.id],
    );
    res.json(rows);
  });

  router.post("/alerts/:alertId/ack", async (req, res) => {
    const alertId = req.params.alertId;
    const found = UUID.test(alertId) ? (await pool.query("SELECT child_id FROM alerts WHERE id = $1", [alertId])).rows[0] : undefined;
    // A missing or malformed alert goes through ownedChild too, so it costs the same audit row as a foreign one (SEC-1).
    const detail = { method: req.method, path: req.path.slice(0, 256) };
    if (!(await ownedChild(pool, res.locals.parentId, found?.child_id ?? "", req.ip, detail))) return fail(res, 404, "NOT_FOUND", "No such alert");

    // The ack does not close the episode (D-2): the child is still outside until a decision says otherwise.
    const { rows } = await pool.query<Alert>(
      `UPDATE alerts SET status = 'ACKED', acked_at = now(), delivered_at = coalesce(delivered_at, now())
       WHERE id = $1 AND status IN ('PENDING', 'DELIVERED') RETURNING ${COLUMNS}`,
      [alertId],
    );
    if (rows[0]) {
      await realtime.emitToChild(rows[0].child_id, "alert:updated", rows[0]);
      return res.json(rows[0]);
    }
    const current = (await pool.query<Alert>(`SELECT ${COLUMNS} FROM alerts WHERE id = $1`, [alertId])).rows[0];
    // The child (and its alerts) can be deleted between the two queries.
    if (!current) return fail(res, 404, "NOT_FOUND", "No such alert");
    if (current.status === "CANCELLED") return fail(res, 409, "CONFLICT", "The alert was cancelled");
    res.json(current);
  });
}
