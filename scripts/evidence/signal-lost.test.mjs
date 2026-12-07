import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseExport } from "../../gps-cloud/src/replay.ts";
import { deviceFiles, findGaps, LIMIT_S, MIN_TRIALS, scoreTrials, verdict } from "./signal-lost.mjs";

const at = (s) => ({ t: Date.UTC(2026, 11, 1) + s * 1000, lat: 10, lon: 106 });

describe("findGaps", () => {
  it("lists only pauses longer than the 65 s limit, as offsets from the first row", () => {
    const rows = [0, 5, 75.5, 80, 144, 150, 300].map(at);
    expect(findGaps(rows)).toEqual([
      { fromS: 5, toS: 75.5 },
      { fromS: 150, toS: 300 },
    ]);
  });

  it("finds nothing in a file without a pause", () => {
    expect(findGaps([0, 5, 10].map(at))).toEqual([]);
  });

  it.each([1, 2, 3, 4, 5])("gaps-%i-synthetic.csv holds 11 distinct gaps of 70-150 s", (n) => {
    const gaps = findGaps(parseExport(readFileSync(new URL(`../../data/exports/gaps-${n}-synthetic.csv`, import.meta.url), "utf8")));
    expect(gaps).toHaveLength(11);
    for (const g of gaps) {
      expect(g.toS - g.fromS).toBeGreaterThanOrEqual(70);
      expect(g.toS - g.fromS).toBeLessThanOrEqual(150);
    }
  });

  const real = (file) => findGaps(parseExport(readFileSync(new URL(`../../data/exports/${file}`, import.meta.url), "utf8")));

  it("phone-real.csv, the iPhone export, parses and holds its one 208 s signal loss", () => {
    expect(real("phone-real.csv").map((g) => Math.round(g.toS - g.fromS))).toEqual([208]);
  });

  it("phone-real-gaps.csv holds 3 laps of the real loss plus 6 added gaps of 70-150 s", () => {
    const lengths = real("phone-real-gaps.csv").map((g) => g.toS - g.fromS);
    expect(lengths.filter((s) => Math.round(s) === 208)).toHaveLength(3);
    expect(lengths.filter((s) => s >= 70 && s <= 150)).toHaveLength(6);
    expect(lengths).toHaveLength(9);
  });
});

describe("scoreTrials", () => {
  const start = 1_000_000;
  const gap = { fromS: 100, toS: 200 };
  const alert = (createdS, deliveredS, lastFixS = 100) => ({
    created: start + createdS * 1000,
    delivered: deliveredS === null ? null : start + deliveredS * 1000,
    last_fix: start + lastFixS * 1000,
  });

  it("times a trial from the last fix before the gap to the delivery", () => {
    expect(scoreTrials([gap], [alert(160.5, 161.2)], start)).toEqual([{ ...gap, seconds: 61.2, pass: true }]);
  });

  it(`fails a delivery after ${LIMIT_S} s, an undelivered alert and a gap without an alert`, () => {
    expect(scoreTrials([gap], [alert(165, 165.5)], start)[0]).toMatchObject({ seconds: 65.5, pass: false });
    expect(scoreTrials([gap], [alert(161, null)], start)[0]).toMatchObject({ seconds: null, pass: false });
    expect(scoreTrials([gap], [], start)[0]).toMatchObject({ seconds: null, pass: false });
  });

  it("does not count an alert raised outside the gap", () => {
    expect(scoreTrials([gap], [alert(90, 91, 20), alert(215, 216, 150)], start)[0]).toMatchObject({ pass: false });
  });
});

it("deviceFiles reads GPS_CLOUD_DEVICES; only the device id is case-insensitive", () => {
  expect(deviceFiles("gap-1=data/exports/gaps-1-synthetic.csv, Real=data/exports/Real-Export.csv")).toEqual({
    "gap-1": "data/exports/gaps-1-synthetic.csv",
    real: "data/exports/Real-Export.csv",
  });
});

describe("verdict", () => {
  const trials = (n, failed = 0) => Array.from({ length: n }, (_, i) => ({ seconds: 61, pass: i >= failed }));

  it(`fails the default run below ${MIN_TRIALS} trials (AC 8), even when each trial passed`, () => {
    expect(verdict(trials(49), false)).toEqual({ pass: false, note: `AC 8 needs >= ${MIN_TRIALS} trials` });
    expect(verdict(trials(MIN_TRIALS), false)).toEqual({ pass: true, note: "" });
  });

  it("marks a run limited by --devices or --minutes as partial and judges only its trials", () => {
    expect(verdict(trials(10), true)).toEqual({ pass: true, note: "partial run" });
    expect(verdict(trials(10, 1), true)).toEqual({ pass: false, note: "partial run" });
    expect(verdict([], true).pass).toBe(false);
  });

  it("fails on any failed trial", () => {
    expect(verdict(trials(55, 1), false).pass).toBe(false);
  });
});
