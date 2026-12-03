import type express from "express";
import type pg from "pg";
import { fail } from "./auth.ts";
import type { Area, AreaValidationReason as Reason, Point, QuadArea } from "../../shared/src/api.ts";
import { R, isDegenerate, isSelfCrossing, longestSpan, quadArea } from "./geometry.ts";

// Web Mercator (the Leaflet map) ends at about 85.05 degrees; the limit also keeps every area off the poles.
const MAX_LAT = 85;

const MESSAGES: Record<Reason, string> = {
  RADIUS_RANGE: "radius_m must be 10 to 5000",
  COORD_RANGE: "lat must be -85 to 85 and lon -180 to 180",
  NOT_FINITE: "must be a finite number",
  QUAD_CORNERS: "a quad needs exactly 4 corners",
  QUAD_SELF_CROSSING: "the quad edges must not cross or touch",
  QUAD_DEGENERATE: "the quad has a repeated corner or three corners on one line",
  AREA_TOO_LARGE: "the area must be at most 5000 m across and must not cross longitude 180",
  AREA_TOO_SMALL: "the quad must cover at least 314 m2, like a circle of 10 m",
  KIND: "kind must be circle (center, radius_m) or quad (corners)",
};

class Invalid extends Error {
  readonly field: string;
  readonly reason: Reason;
  constructor(field: string, reason: Reason) {
    super(`${field}: ${MESSAGES[reason]}`);
    this.field = field;
    this.reason = reason;
  }
}

function num(value: unknown, field: string, min: number, max: number, reason: Reason): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Invalid(field, "NOT_FINITE");
  if (value < min || value > max) throw new Invalid(field, reason);
  return value;
}

function point(value: unknown, field: string): Point {
  const p = (value ?? {}) as Record<string, unknown>;
  return { lat: num(p.lat, `${field}.lat`, -MAX_LAT, MAX_LAT, "COORD_RANGE"), lon: num(p.lon, `${field}.lon`, -180, 180, "COORD_RANGE") };
}

// Builds a fresh object, so unknown properties never reach the database or the response.
function readArea(body: unknown): Area {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  if (b.kind === "circle" && b.corners === undefined) {
    const center = point(b.center, "center");
    const radius_m = num(b.radius_m, "radius_m", 10, 5000, "RADIUS_RANGE");
    const lonReach = (radius_m / (R * Math.cos((center.lat * Math.PI) / 180)) / Math.PI) * 180;
    if (Math.abs(center.lon) + lonReach >= 180) throw new Invalid("radius_m", "AREA_TOO_LARGE");
    return { kind: "circle", center, radius_m };
  }
  if (b.kind !== "quad" || b.center !== undefined || b.radius_m !== undefined) throw new Invalid("kind", "KIND");
  if (!Array.isArray(b.corners) || b.corners.length !== 4) throw new Invalid("corners", "QUAD_CORNERS");
  const corners = b.corners.map((c, i) => point(c, `corners[${i}]`)) as QuadArea["corners"];
  // 1 µm absorbs float error, so a span drawn at exactly 5000 m passes.
  if (longestSpan(corners) > 5000 + 1e-6) throw new Invalid("corners", "AREA_TOO_LARGE");
  if (isDegenerate(corners)) throw new Invalid("corners", "QUAD_DEGENERATE");
  if (isSelfCrossing(corners)) throw new Invalid("corners", "QUAD_SELF_CROSSING");
  // π·10², the smallest circle: with 5 to 10 m GPS error a smaller area always reads OUTSIDE.
  if (quadArea(corners) < Math.PI * 100) throw new Invalid("corners", "AREA_TOO_SMALL");
  return { kind: "quad", corners };
}

type AreaRow = { center_lat: number; center_lon: number; radius_m: number | null; quad_lat: number[]; quad_lon: number[] };

function toArea(row: AreaRow): Area {
  return row.radius_m === null
    ? { kind: "quad", corners: row.quad_lat.map((lat, i) => ({ lat, lon: row.quad_lon[i]! })) as QuadArea["corners"] }
    : { kind: "circle", center: { lat: row.center_lat, lon: row.center_lon }, radius_m: row.radius_m };
}

export async function saveArea(pool: pg.Pool, childId: string, area: Area) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Parallel saves for one child queue on this lock, so each one reads the version the previous one wrote (D20-1).
    // NO KEY UPDATE: a FOR UPDATE would block the FK checks of the worker's decision, which holds the area row (deadlock).
    await client.query("SELECT 1 FROM children WHERE id = $1 FOR NO KEY UPDATE", [childId]);
    await client.query("UPDATE areas SET active = false WHERE child_id = $1 AND active", [childId]);
    const c = area.kind === "circle" ? area : null;
    const q = area.kind === "quad" ? area.corners : null;
    const { rows } = await client.query(
      `INSERT INTO areas (child_id, version, kind, center_lat, center_lon, radius_m, quad_lat, quad_lon)
       SELECT $1, coalesce(max(version), 0) + 1, $2, $3, $4, $5, $6, $7 FROM areas WHERE child_id = $1
       RETURNING version`,
      [childId, area.kind, c?.center.lat, c?.center.lon, c?.radius_m, q?.map((p) => p.lat), q?.map((p) => p.lon)],
    );
    await client.query("COMMIT");
    client.release();
    return { config_version: rows[0].version as number, area };
  } catch (err) {
    // The save error is the one to report; a ROLLBACK on a lost connection fails too.
    await client.query("ROLLBACK").catch(() => {});
    // true destroys the client: its connection state is unknown after a failure.
    client.release(true);
    throw err;
  }
}

export function addAreaRoutes(router: express.Router, pool: pg.Pool): void {
  router.get("/children/:childId/area", async (_req, res) => {
    const { rows } = await pool.query(
      "SELECT version, center_lat, center_lon, radius_m, quad_lat, quad_lon FROM areas WHERE child_id = $1 AND active",
      [res.locals.child.id],
    );
    res.json(rows[0] ? { config_version: rows[0].version, area: toArea(rows[0]) } : { config_version: 0, area: null });
  });

  router.put("/children/:childId/area", async (req, res) => {
    let area: Area;
    try {
      area = readArea(req.body);
    } catch (err) {
      if (!(err instanceof Invalid)) throw err;
      return fail(res, 400, "VALIDATION", err.message, { field: err.field, reason: err.reason });
    }
    res.json(await saveArea(pool, res.locals.child.id, area));
  });
}
