import booleanPointInPolygon from "@turf/boolean-point-in-polygon";
import distance from "@turf/distance";
import { point, polygon } from "@turf/helpers";

export type LatLon = { lat: number; lon: number };
export type Result = "INSIDE" | "OUTSIDE";

const EARTH_RADIUS_M = 6371008.8;
const BAND_M = 0.01;
const toRad = Math.PI / 180;

const toPoint = (p: LatLon) => point([p.lon, p.lat]);

export function checkCircle(p: LatLon, center: LatLon, radiusM: number): Result {
  const d = distance(toPoint(center), toPoint(p), { units: "meters" });
  return d <= radiusM + BAND_M ? "INSIDE" : "OUTSIDE";
}

export function checkQuad(p: LatLon, corners: LatLon[]): Result {
  const near = corners.some((a, i) => segmentDistance(p, a, corners[(i + 1) % 4]!, p.lat) <= BAND_M);
  if (near) return "INSIDE";
  const ring = [...corners, corners[0]!].map((c) => [c.lon, c.lat]);
  return booleanPointInPolygon(toPoint(p), polygon([ring])) ? "INSIDE" : "OUTSIDE";
}

export function isDegenerateQuad(corners: LatLon[]): boolean {
  // Turf's geodesic point-to-line distance is forbidden by the spec; use the local plane.
  const lat0 = corners.reduce((sum, c) => sum + c.lat, 0) / 4;
  const xy = corners.map((c) => toPlane(c, lat0));
  return xy.some((c, i) =>
    xy.some((a, j) =>
      xy.some((b, k) => {
        if (i === j || i === k || j >= k) return false;
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len <= BAND_M) return true;
        const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
        return Math.abs(cross) / len <= BAND_M || Math.hypot(c.x - a.x, c.y - a.y) <= BAND_M;
      }),
    ),
  );
}

function toPlane(c: LatLon, lat0: number) {
  return { x: EARTH_RADIUS_M * c.lon * toRad * Math.cos(lat0 * toRad), y: EARTH_RADIUS_M * c.lat * toRad };
}

function segmentDistance(p: LatLon, a: LatLon, b: LatLon, lat0: number): number {
  const [P, A, B] = [toPlane(p, lat0), toPlane(a, lat0), toPlane(b, lat0)];
  const [dx, dy] = [B.x - A.x, B.y - A.y];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((P.x - A.x) * dx + (P.y - A.y) * dy) / len2));
  return Math.hypot(P.x - (A.x + t * dx), P.y - (A.y + t * dy));
}
