export interface Point {
  lat: number;
  lon: number;
}
export type Area =
  | { kind: "circle"; center: Point; radius_m: number }
  | { kind: "quad"; corners: Point[] };

const R = 6_371_008.8;
const BAND_M = 0.01;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversine(a: Point, b: Point): number {
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Local equirectangular plane (metres) with the latitude of `lat0`, as docs/checker-spec.md §Quad rule.
function project(p: Point, origin: Point, lat0: number): [number, number] {
  return [R * rad(p.lon - origin.lon) * Math.cos(rad(lat0)), R * rad(p.lat - origin.lat)];
}

function segmentDistance(p: [number, number], a: [number, number], b: [number, number]): number {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function lineDistance(p: [number, number], a: [number, number], b: [number, number]): number {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  return Math.abs(dx * (p[1] - a[1]) - dy * (p[0] - a[0])) / Math.hypot(dx, dy);
}

export function isDegenerate(corners: Point[]): boolean {
  const lat0 = corners.reduce((s, c) => s + c.lat, 0) / corners.length;
  const xy = corners.map((c) => project(c, corners[0]!, lat0));
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      if (Math.hypot(xy[i]![0] - xy[j]![0], xy[i]![1] - xy[j]![1]) <= BAND_M) return true;
      for (let k = 0; k < 4; k++) {
        if (k !== i && k !== j && lineDistance(xy[k]!, xy[i]!, xy[j]!) <= BAND_M) return true;
      }
    }
  }
  return false;
}

// Crossing number in the (lon, lat) plane; equals the winding number for a simple polygon.
function rayCast(p: Point, corners: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = corners.length - 1; i < corners.length; j = i++) {
    const a = corners[i]!;
    const b = corners[j]!;
    if (a.lat > p.lat !== b.lat > p.lat && p.lon < ((b.lon - a.lon) * (p.lat - a.lat)) / (b.lat - a.lat) + a.lon) {
      inside = !inside;
    }
  }
  return inside;
}

export function check(point: Point, area: Area): "INSIDE" | "OUTSIDE" {
  if (area.kind === "circle") {
    return haversine(area.center, point) <= area.radius_m + BAND_M ? "INSIDE" : "OUTSIDE";
  }
  const xy = area.corners.map((q) => project(q, point, point.lat));
  const onBoundary = xy.some((q, i) => segmentDistance([0, 0], q, xy[(i + 1) % 4]!) <= BAND_M);
  return onBoundary || rayCast(point, area.corners) ? "INSIDE" : "OUTSIDE";
}
