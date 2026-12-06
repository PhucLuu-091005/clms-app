// CM-45 (D10-2): writes data/eval/checker-dataset.json. Each label comes from how the point was built, never from a checker.
// Run: node scripts/evidence/make-dataset.ts
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { CheckArea, CheckPoint, CheckQuad } from "../../shared/src/checker.ts";

export type SampleClass = "clear" | "near" | "band" | "boundary";
export interface Sample {
  id: string;
  class: SampleClass;
  shape: "circle" | "convex" | "concave";
  // Distance to the boundary in metres, negative inside.
  offset_m: number;
  point: CheckPoint;
  area: CheckArea;
  expected: "INSIDE" | "OUTSIDE";
}

export const DATASET_PATH = fileURLToPath(new URL("../../data/eval/checker-dataset.json", import.meta.url));
const SEED = 45;
const COUNTS: Record<SampleClass, number> = { clear: 500, near: 300, band: 200, boundary: 200 };
const OFFSETS: Record<SampleClass, [number, number]> = { clear: [5, 200], near: [0.5, 2], band: [0.01, 0.5], boundary: [0, 0.01] };
const R = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

// mulberry32: small, seeded and identical on every Node version.
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Great-circle destination: the point at exactly `metres` from `from` on the sphere of checker-spec.md.
function destination(from: CheckPoint, bearingDeg: number, metres: number): CheckPoint {
  const d = metres / R;
  const [p1, l1, t] = [rad(from.lat), rad(from.lon), rad(bearingDeg)];
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(t));
  const l2 = l1 + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: deg(p2), lon: deg(l2) };
}

// Metres east/north of `origin` in the local plane of checker-spec.md §Quad rule, and back.
const toPlane = (p: CheckPoint, origin: CheckPoint, lat0: number) => [R * rad(p.lon - origin.lon) * Math.cos(rad(lat0)), R * rad(p.lat - origin.lat)] as const;
const fromPlane = (x: number, y: number, origin: CheckPoint, lat0: number): CheckPoint => ({
  lat: origin.lat + deg(y / R),
  lon: origin.lon + deg(x / (R * Math.cos(rad(lat0)))),
});

function edgeDistance(p: CheckPoint, a: CheckPoint, b: CheckPoint): number {
  const [ax, ay] = toPlane(a, p, p.lat);
  const [bx, by] = toPlane(b, p, p.lat);
  const [dx, dy] = [bx - ax, by - ay];
  const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy)));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

export function makeDataset(seed = SEED): { seed: number; samples: Sample[] } {
  const rnd = random(seed);
  const between = (lo: number, hi: number) => lo + (hi - lo) * rnd();
  // exp/log, not **: V8 computes them with the same fdlibm code on every platform, so the committed file stays reproducible.
  const logBetween = (lo: number, hi: number) => lo * Math.exp(rnd() * Math.log(hi / lo));
  const anywhere = (): CheckPoint => ({ lat: between(-40, 75), lon: between(-170, 170) });

  function circle(cls: SampleClass) {
    const center = anywhere();
    const radius_m = logBetween(10, 5000);
    const [lo, hi] = OFFSETS[cls];
    const outside = rnd() < 0.5;
    // An inside clear point needs room: a 10 m circle has only 5 to 10 m of it.
    const offset = between(lo, outside ? hi : Math.min(hi, radius_m));
    const signed = outside ? offset : -offset;
    return { shape: "circle" as const, offset_m: signed, point: destination(center, between(0, 360), radius_m + signed), area: { kind: "circle" as const, center, radius_m } };
  }

  function quadCorners(concave: boolean): CheckQuad["corners"] {
    const origin = anywhere();
    let xy: [number, number][];
    if (concave) {
      // A dart: the third corner lies inside the triangle of the other three, so it is the reflex corner.
      const size = logBetween(40, 3500);
      const [w, h] = [size * between(0.5, 1), size * between(0.5, 1)];
      xy = [[0, 0], [w, 0], [w * between(0.2, 0.4), h * between(0.2, 0.4)], [0, h]];
    } else {
      // Four points in angular order on an ellipse form a convex quad; the longest span is at most 2 * half.
      const half = logBetween(20, 2500);
      const ry = half * between(0.3, 1);
      xy = [0, 1, 2, 3].map((k) => {
        const a = (k * Math.PI) / 2 + between(-0.5, 0.5);
        return [half * Math.cos(a), ry * Math.sin(a)];
      });
    }
    const turn = between(0, 2 * Math.PI);
    const corners = xy.map(([x, y]) => fromPlane(x * Math.cos(turn) - y * Math.sin(turn), x * Math.sin(turn) + y * Math.cos(turn), origin, origin.lat));
    const start = Math.floor(rnd() * 4);
    const rotated = [...corners.slice(start), ...corners.slice(0, start)];
    return (rnd() < 0.5 ? rotated.reverse() : rotated) as CheckQuad["corners"];
  }

  function quad(cls: SampleClass) {
    const concave = rnd() < 0.5;
    const shape = concave ? ("concave" as const) : ("convex" as const);
    const [lo, hi] = OFFSETS[cls];
    for (;;) {
      const corners = quadCorners(concave);
      const area = { kind: "quad" as const, corners };
      if (cls === "boundary" && rnd() < 0.1) return { shape, offset_m: 0, point: corners[Math.floor(rnd() * 4)]!, area };
      const ccw = corners.reduce((s, a, i) => s + a.lon * corners[(i + 1) % 4]!.lat - corners[(i + 1) % 4]!.lon * a.lat, 0) > 0;
      const i = Math.floor(rnd() * 4);
      const [a, b] = [corners[i]!, corners[(i + 1) % 4]!];
      const t = between(0.15, 0.85);
      const foot = { lat: a.lat + t * (b.lat - a.lat), lon: a.lon + t * (b.lon - a.lon) };
      const [dx, dy] = toPlane(b, a, foot.lat);
      const len = Math.hypot(dx, dy);
      // The left normal points into a counter-clockwise polygon.
      const [nx, ny] = ccw ? [-dy / len, dx / len] : [dy / len, -dx / len];
      const outside = rnd() < 0.5;
      const offset = between(lo, hi);
      const out = outside ? offset : -offset;
      const point = fromPlane(-nx * out, -ny * out, foot, foot.lat);
      // Kept only when the built edge is the nearest one: then no other edge lies between the point and its edge,
      // so the side is right, and the class holds in the plane the checkers use.
      const distance = Math.min(...corners.map((c, k) => edgeDistance(point, c, corners[(k + 1) % 4]!)));
      if (Math.abs(distance - offset) > 1e-4 * offset + 1e-6 || distance < lo || distance > hi) continue;
      return { shape, offset_m: outside ? distance : -distance, point, area };
    }
  }

  const samples: Sample[] = [];
  for (const cls of Object.keys(COUNTS) as SampleClass[]) {
    for (let n = 0; n < COUNTS[cls]; n++) {
      const s = n % 2 ? quad(cls) : circle(cls);
      const expected = cls === "boundary" || s.offset_m < 0 ? "INSIDE" : "OUTSIDE";
      samples.push({ id: `${cls}-${String(n + 1).padStart(3, "0")}`, class: cls, ...s, expected });
    }
  }
  return { seed, samples };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { seed, samples } = makeDataset();
  mkdirSync(dirname(DATASET_PATH), { recursive: true });
  // One sample per line keeps a regenerated file reviewable as a diff.
  writeFileSync(DATASET_PATH, `{"seed":${seed},"samples":[\n${samples.map((s) => JSON.stringify(s)).join(",\n")}\n]}\n`);
  console.log(`${samples.length} samples written to ${DATASET_PATH}`);
}
