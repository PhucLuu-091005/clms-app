import express from "express";
import type pg from "pg";
import { UUID, fail } from "./auth.ts";

const EXTERNAL_ID = /^[A-Za-z0-9._-]{1,64}$/;
const SELECT = `SELECT c.id, c.name, d.external_id AS device_external_id
  FROM children c LEFT JOIN devices d ON d.child_id = c.id`;

export function childRoutes(pool: pg.Pool): express.Router {
  const router = express.Router();

  router.get("/children", async (_req, res) => {
    const { rows } = await pool.query(`${SELECT} WHERE c.parent_id = $1 ORDER BY c.created_at, c.id`, [
      res.locals.parentId,
    ]);
    res.json(rows);
  });

  router.post("/children", async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name || [...name].length > 100 || /[\u0000-\u001f\u007f]/.test(name)) return fail(res, 400, "VALIDATION", "name must be 1 to 100 characters");
    const { rows } = await pool.query(
      "INSERT INTO children (parent_id, name) VALUES ($1, $2) RETURNING id, name, NULL::text AS device_external_id",
      [res.locals.parentId, name],
    );
    res.status(201).json(rows[0]);
  });

  // Another parent's child and a malformed id both answer 404, so a caller learns nothing about which ids exist.
  async function findOwn(childId: string, parentId: string) {
    if (!UUID.test(childId)) return undefined;
    const { rows } = await pool.query(`${SELECT} WHERE c.id = $1 AND c.parent_id = $2`, [childId, parentId]);
    return rows[0];
  }

  router.get("/children/:childId", async (req, res) => {
    const child = await findOwn(req.params.childId, res.locals.parentId);
    if (!child) return fail(res, 404, "NOT_FOUND", "No such child");
    res.json(child);
  });

  router.put("/children/:childId/device", async (req, res) => {
    const child = await findOwn(req.params.childId, res.locals.parentId);
    if (!child) return fail(res, 404, "NOT_FOUND", "No such child");
    const externalId = typeof req.body?.external_id === "string" ? req.body.external_id.trim().toLowerCase() : "";
    if (!EXTERNAL_ID.test(externalId)) {
      return fail(res, 400, "VALIDATION", "external_id must be 1 to 64 characters of A-Z a-z 0-9 . _ -");
    }
    try {
      // export_file belongs to the old device, so a replacement clears it; relinking the same device keeps it.
      await pool.query(
        `INSERT INTO devices (child_id, external_id) VALUES ($1, $2)
         ON CONFLICT (child_id) DO UPDATE SET external_id = EXCLUDED.external_id, export_file = NULL
         WHERE devices.external_id <> EXCLUDED.external_id`,
        [child.id, externalId],
      );
    } catch (err) {
      // Also covers two parents racing for the same device.
      if ((err as { code?: string }).code === "23505") return fail(res, 409, "CONFLICT", "The device is already linked");
      throw err;
    }
    res.json({ ...child, device_external_id: externalId });
  });

  return router;
}
