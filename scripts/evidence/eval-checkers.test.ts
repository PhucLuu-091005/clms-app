import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CheckArea, CheckPoint } from "../../shared/src/checker.ts";
import { evaluate } from "./eval-checkers.ts";
import { DATASET_PATH, makeDataset, type Sample } from "./make-dataset.ts";

const committed = JSON.parse(readFileSync(DATASET_PATH, "utf8")) as { seed: number; samples: Sample[] };
const samples = committed.samples;

// An independent reference, so a generator bug cannot label its own samples (same formulas as checker-examples.test.ts).
const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;
const haversine = (a: CheckPoint, b: CheckPoint) => {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const edgeDistance = (p: CheckPoint, a: CheckPoint, b: CheckPoint) => {
  const xy = (q: CheckPoint) => [R * rad(q.lon - p.lon) * Math.cos(rad(p.lat)), R * rad(q.lat - p.lat)] as const;
  const [ax, ay] = xy(a);
  const [bx, by] = xy(b);
  const len2 = (bx - ax) ** 2 + (by - ay) ** 2;
  const t = Math.max(0, Math.min(1, -(ax * (bx - ax) + ay * (by - ay)) / len2));
  return Math.hypot(ax + t * (bx - ax), ay + t * (by - ay));
};
const inPolygon = (p: CheckPoint, c: CheckPoint[]) =>
  c.reduce((inside, a, i) => {
    const b = c[(i + 1) % c.length]!;
    const crosses = a.lat > p.lat !== b.lat > p.lat && p.lon < a.lon + ((p.lat - a.lat) * (b.lon - a.lon)) / (b.lat - a.lat);
    return crosses ? !inside : inside;
  }, false);
const measure = (p: CheckPoint, area: CheckArea) => {
  if (area.kind === "circle") {
    const d = haversine(area.center, p);
    return { distance: Math.abs(d - area.radius_m), inside: d < area.radius_m };
  }
  const c = area.corners;
  return { distance: Math.min(...c.map((a, i) => edgeDistance(p, a, c[(i + 1) % 4]!))), inside: inPolygon(p, c) };
};

describe("CM-45 checker dataset (data/eval)", () => {
  it("is what the seeded generator makes", () => {
    // Node 22 and 26 differ in the last bit of Math.asin and friends, so numbers match to 1e-12 relative.
    const same = (a: unknown, b: unknown): boolean =>
      typeof a === "number" && typeof b === "number"
        ? Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a))
        : a !== null && typeof a === "object" && b !== null && typeof b === "object"
          ? Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => same(v, (b as Record<string, unknown>)[k]))
          : a === b;
    const made = makeDataset();
    expect(made.samples.map((s) => [s.id, s.expected])).toEqual(samples.map((s) => [s.id, s.expected]));
    expect(same(made, committed)).toBe(true);
  });

  it("holds at least 1000 samples, 300 of them within 2 m of the boundary, circles and both quad shapes", () => {
    expect(samples.length).toBeGreaterThanOrEqual(1000);
    expect(samples.filter((s) => s.class !== "clear").length).toBeGreaterThanOrEqual(300);
    expect(new Set(samples.map((s) => s.id)).size).toBe(samples.length);
    for (const c of ["clear", "near", "band", "boundary"]) {
      for (const kind of ["circle", "quad"]) expect(samples.some((s) => s.class === c && s.area.kind === kind), `${c} ${kind}`).toBe(true);
    }
    expect(samples.some((s) => s.shape === "concave")).toBe(true);
    expect(samples.some((s) => s.shape === "convex")).toBe(true);
    const lats = samples.map((s) => s.point.lat);
    expect(Math.min(...lats)).toBeLessThan(-35);
    expect(Math.max(...lats)).toBeGreaterThan(70);
    const radii = samples.flatMap((s) => (s.area.kind === "circle" ? [s.area.radius_m] : []));
    expect(Math.min(...radii)).toBeGreaterThanOrEqual(10);
    expect(Math.max(...radii)).toBeLessThanOrEqual(5000);
    for (const s of samples) {
      if (s.area.kind !== "quad") continue;
      const c = s.area.corners;
      for (const a of c) for (const b of c) expect(haversine(a, b), s.id).toBeLessThanOrEqual(5000);
    }
  });

  it("labels every sample as the reference measures it, with its class distance", () => {
    const bounds = { clear: [5, Infinity], near: [0.5, 2], band: [0.01, 0.5], boundary: [0, 0.01] } as const;
    for (const s of samples) {
      const { distance, inside } = measure(s.point, s.area);
      const [lo, hi] = bounds[s.class];
      expect(Math.abs(distance - Math.abs(s.offset_m)), `${s.id} distance`).toBeLessThanOrEqual(1e-6);
      expect(distance, `${s.id} class`).toBeGreaterThanOrEqual(lo);
      expect(distance, `${s.id} class`).toBeLessThanOrEqual(hi);
      expect(distance <= 0.01 || inside ? "INSIDE" : "OUTSIDE", s.id).toBe(s.expected);
    }
  });
});

describe("CM-45 checker and voter accuracy", () => {
  it("each checker is right on every clear, near and boundary sample, and the voter on at least 99.9 %", async () => {
    const report = await evaluate(samples);
    console.log(report.table);
    expect(report.failures).toEqual([]);
    expect(report.voterAccuracy).toBeGreaterThanOrEqual(0.999);
  });

  it("fails when one expected label outside the 0.01-0.5 m band is wrong", async () => {
    const target = samples.findIndex((s) => s.class !== "band");
    const corrupted = samples.map((s, i) => (i === target ? { ...s, expected: s.expected === "INSIDE" ? "OUTSIDE" : "INSIDE" } : s)) as Sample[];
    const report = await evaluate(corrupted);
    expect(report.failures.length).toBeGreaterThan(0);
  });
});
