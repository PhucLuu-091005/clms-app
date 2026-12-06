import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseExport } from "../../gps-cloud/src/replay.ts";
import { areaOf, percentile, stats } from "./latency.mjs";

describe("percentile", () => {
  it("takes the nearest rank, so each value is a measured one", () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(sorted, 50)).toBe(50);
    expect(percentile(sorted, 95)).toBe(95);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([1, 2, 3], 50)).toBe(2);
    expect(percentile([], 50)).toBeNull();
  });

  it("stats sorts its input and gives the max", () => {
    expect(stats([900, 10, 20, 30])).toEqual({ n: 4, p50: 20, p95: 900, max: 900 });
    expect(stats([])).toEqual({ n: 0, p50: null, p95: null, max: null });
  });
});

describe("walk-synthetic.csv with the latency areas", () => {
  const rows = parseExport(readFileSync(new URL("../../data/exports/walk-synthetic.csv", import.meta.url), "utf8"));
  const metres = (a, b) => {
    const k = Math.PI / 180;
    const x = (b.lon - a.lon) * k * Math.cos(((a.lat + b.lat) / 2) * k);
    return Math.hypot(x, (b.lat - a.lat) * k) * 6_371_008.8;
  };

  it("lasts over 30 min of setup plus run, at walking speed (far under the 55 m/s JUMP limit)", () => {
    expect(rows.at(-1).t - rows[0].t).toBeGreaterThanOrEqual(40 * 60_000);
    for (let i = 1; i < rows.length; i++) expect(metres(rows[i - 1], rows[i]) / ((rows[i].t - rows[i - 1].t) / 1000)).toBeLessThan(2);
  });

  it("crosses each of the 20 area boundaries at least 4 times in 30 min", () => {
    const run = rows.filter((r) => r.t - rows[0].t <= 30 * 60_000);
    for (let i = 0; i < 20; i++) {
      const { center, radius_m } = areaOf(i, 20);
      let crossings = 0;
      for (let j = 1; j < run.length; j++) crossings += Number(metres(run[j - 1], center) <= radius_m !== metres(run[j], center) <= radius_m);
      expect(crossings, `area ${i + 1}`).toBeGreaterThanOrEqual(4);
    }
  });
});
