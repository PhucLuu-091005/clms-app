import type express from "express";
import type pg from "pg";
import { UUID, fail } from "./auth.ts";

export const CHILD_SELECT = `SELECT c.id, c.name, d.external_id AS device_external_id
  FROM children c LEFT JOIN devices d ON d.child_id = c.id`;

// Another parent's child, a missing child and a malformed id all return null, so a caller learns nothing about which ids exist.
// Each denial writes one audit row (SEC-1); an allowed access writes none.
export async function ownedChild(pool: pg.Pool, parentId: string, childId: string, ip: string | undefined, detail: object) {
  const valid = UUID.test(childId);
  if (valid) {
    const { rows } = await pool.query(`${CHILD_SELECT} WHERE c.id = $1 AND c.parent_id = $2`, [childId, parentId]);
    if (rows[0]) return rows[0];
  }
  // A malformed id cannot go into the uuid column, so its raw text goes into detail.
  // jsonb rejects NUL and lone surrogates, and a failed insert would leave the denial unlogged.
  await pool.query("INSERT INTO audit_log (parent_id, action, child_id, ip, detail) VALUES ($1, 'child.access_denied', $2, $3, $4)", [
    parentId,
    valid ? childId : null,
    ip,
    valid ? detail : { ...detail, raw_child_id: childId.replaceAll("\u0000", "").slice(0, 64).toWellFormed() },
  ]);
  return null;
}

export const childGuard =
  (pool: pg.Pool): express.RequestParamHandler =>
  async (req, res, next, childId) => {
    const detail = { method: req.method, path: req.path.slice(0, 256) };
    const child = await ownedChild(pool, res.locals.parentId, childId, req.ip, detail);
    if (!child) return fail(res, 404, "NOT_FOUND", "No such child");
    res.locals.child = child;
    next();
  };
