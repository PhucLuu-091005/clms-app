import type { Point } from "../../shared/src/api.ts";

// Same earth model and planes as docs/checker-spec.md, so the API accepts exactly the quads the checkers can judge.
export const R = 6371008.8;

const rad = (deg: number) => (deg * Math.PI) / 180;
const pairs = <T>(xs: T[]) => xs.flatMap((x, i) => xs.slice(i + 1).map((y) => [x, y] as const));

function orient(p: Point, q: Point, r: Point): number {
  return Math.sign((q.lon - p.lon) * (r.lat - p.lat) - (q.lat - p.lat) * (r.lon - p.lon));
}
const within = (p: Point, q: Point, r: Point) =>
  Math.min(p.lon, r.lon) <= q.lon && q.lon <= Math.max(p.lon, r.lon) && Math.min(p.lat, r.lat) <= q.lat && q.lat <= Math.max(p.lat, r.lat);

// Touching counts as intersecting: a quad whose edges touch is not a simple polygon.
export function segmentsIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
  const [o1, o2, o3, o4] = [orient(a, b, c), orient(a, b, d), orient(c, d, a), orient(c, d, b)];
  if (o1 !== o2 && o3 !== o4) return true;
  return (
    (o1 === 0 && within(a, c, b)) || (o2 === 0 && within(a, d, b)) || (o3 === 0 && within(c, a, d)) || (o4 === 0 && within(c, b, d))
  );
}

export function isSelfCrossing([p0, p1, p2, p3]: Point[]): boolean {
  return segmentsIntersect(p0!, p1!, p2!, p3!) || segmentsIntersect(p1!, p2!, p3!, p0!);
}

export function planeDistance(p: Point, q: Point): number {
  const dx = R * rad(q.lon - p.lon) * Math.cos(rad((p.lat + q.lat) / 2));
  return Math.hypot(dx, R * rad(q.lat - p.lat));
}

export function longestSpan(corners: Point[]): number {
  return Math.max(...pairs(corners).map(([p, q]) => planeDistance(p, q)));
}

function toPlane(corners: Point[]) {
  const cos0 = Math.cos(rad(corners.reduce((s, c) => s + c.lat, 0) / corners.length));
  return corners.map((c) => [R * rad(c.lon) * cos0, R * rad(c.lat)] as const);
}

// Shoelace formula; only meaningful for a simple polygon.
export function quadArea(corners: Point[]): number {
  const xy = toPlane(corners);
  return Math.abs(xy.reduce((s, [x, y], i) => s + x * xy[(i + 1) % xy.length]![1] - xy[(i + 1) % xy.length]![0] * y, 0)) / 2;
}

// A corner within 1 cm of the line through two others (or of another corner) makes a zero-area triangle;
// the checkers answer 400 for such a quad, so it must never be stored.
export function isDegenerate(corners: Point[]): boolean {
  const xy = toPlane(corners);
  const triples = [[0, 1, 2], [0, 1, 3], [0, 2, 3], [1, 2, 3]];
  return triples.some(([i, j, k]) => {
    const [p, q, r] = [xy[i!]!, xy[j!]!, xy[k!]!];
    const cross = (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    const longest = Math.max(...pairs([p, q, r]).map(([u, v]) => Math.hypot(u[0] - v[0], u[1] - v[1])));
    return Math.abs(cross) <= 0.01 * longest;
  });
}
