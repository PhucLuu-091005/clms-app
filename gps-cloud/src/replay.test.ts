import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createReplay, parseExport } from "./replay.ts";

const CHILD_A = readFileSync(new URL("../../data/exports/child-a-synthetic.csv", import.meta.url), "utf8");
const START = Date.parse("2026-12-03T08:00:00Z");

function clock() {
  let t = START;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const csv = (...rows: string[]) => ["time,value", ...rows, ""].join("\n");
const row = (time: string, lat: number, lon: number) => `${time},"{""lat"":${lat},""lon"":${lon}}"`;

describe("parseExport", () => {
  it("reads the Arduino Cloud time,value file", () => {
    const rows = parseExport(CHILD_A);
    expect(rows).toHaveLength(12);
    expect(rows[0]).toEqual({ t: Date.parse("2026-12-01T01:00:00Z"), lat: 10.7721, lon: 106.6578 });
    expect(rows[11]).toEqual({ t: Date.parse("2026-12-01T01:00:55Z"), lat: 10.7721, lon: 106.66055 });
  });

  it.each([
    ["a wrong header", "when,where\n", 1],
    ["no rows", "time,value\n", 1],
    ["bad JSON", csv(row("2026-12-01T01:00:00Z", 1, 2), '2026-12-01T01:00:05Z,"{lat"'), 3],
    ["a missing lon", csv('2026-12-01T01:00:00Z,"{""lat"":1}"'), 2],
    ["a null lat", csv('2026-12-01T01:00:00Z,"{""lat"":null,""lon"":2}"'), 2],
    ["a bad time", csv(row("soon", 1, 2)), 2],
    ["a time that goes back", csv(row("2026-12-01T01:00:05Z", 1, 2), row("2026-12-01T01:00:00Z", 1, 2)), 3],
  ])("stops on %s with the line number", (_name, text, line) => {
    expect(() => parseExport(text)).toThrow(`line ${line}`);
  });
});

describe("createReplay", () => {
  const rows = parseExport(CHILD_A);

  it("AC1: serves the file row for the elapsed time, recorded at its due wall time", () => {
    const c = clock();
    const replay = createReplay(c.now);
    for (const [elapsed, index] of [[0, 0], [4999, 0], [5000, 1], [7000, 1], [10_000, 2], [54_000, 10]] as const) {
      c.advance(elapsed - (c.now() - START));
      const fix = replay.latest(rows);
      expect(fix).toEqual({ index, lat: rows[index]!.lat, lon: rows[index]!.lon, recordedAt: START + index * 5000 });
    }
  });

  it("AC1: keeps the old row during a gap in the file", () => {
    const gap = parseExport(csv(row("2026-12-01T01:00:00Z", 1, 1), row("2026-12-01T01:00:05Z", 2, 2), row("2026-12-01T01:00:25Z", 3, 3)));
    const c = clock();
    const replay = createReplay(c.now);
    c.advance(20_000);
    expect(replay.latest(gap)).toEqual({ index: 1, lat: 2, lon: 2, recordedAt: START + 5000 });
    c.advance(5000);
    expect(replay.latest(gap)).toEqual({ index: 2, lat: 3, lon: 3, recordedAt: START + 25_000 });
  });

  it("stops at the end of the file and the last fix ages", () => {
    const c = clock();
    const replay = createReplay(c.now);
    c.advance(1_000_000);
    expect(replay.latest(rows)).toMatchObject({ index: 11, recordedAt: START + 55_000 });
  });

  it("speed 10 plays ten times faster", () => {
    const c = clock();
    const replay = createReplay(c.now);
    replay.setSpeed(10);
    c.advance(1000);
    expect(replay.latest(rows)).toMatchObject({ index: 2, recordedAt: START + 1000 });
  });

  it("a speed change keeps the position and the due time of the current row", () => {
    const c = clock();
    const replay = createReplay(c.now);
    c.advance(7000);
    replay.setSpeed(2);
    expect(replay.latest(rows)).toMatchObject({ index: 1, recordedAt: START + 5000 });
    c.advance(1500);
    expect(replay.latest(rows)).toMatchObject({ index: 2, recordedAt: START + 8500 });
  });

  it("pause freezes the row, play resumes from it", () => {
    const c = clock();
    const replay = createReplay(c.now);
    c.advance(6000);
    replay.pause();
    c.advance(60_000);
    expect(replay.latest(rows)).toMatchObject({ index: 1, recordedAt: START + 5000 });
    expect(replay.state()).toEqual({ playing: false, speed: 1 });
    replay.play();
    c.advance(4000);
    expect(replay.latest(rows)).toMatchObject({ index: 2, recordedAt: START + 70_000 });
    expect(replay.state()).toEqual({ playing: true, speed: 1 });
  });

  it("restart goes back to row 0 and plays", () => {
    const c = clock();
    const replay = createReplay(c.now);
    c.advance(30_000);
    replay.pause();
    replay.restart();
    expect(replay.latest(rows)).toMatchObject({ index: 0, recordedAt: START + 30_000 });
    expect(replay.state().playing).toBe(true);
    c.advance(5000);
    expect(replay.latest(rows)).toMatchObject({ index: 1, recordedAt: START + 35_000 });
  });
});
