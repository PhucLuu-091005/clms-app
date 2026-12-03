import { describe, expect, it } from "vitest";
import { check, isDegenerate, type Area, type Point } from "./geo.ts";

const C = { lat: 10.7721, lon: 106.6602 };
const circle: Area = { kind: "circle", center: C, radius_m: 10 };
// 1 m of latitude, so metre offsets stay exact to well below the 0.01 m band
const M = 1 / 111_195.08;
const north = (p: Point, m: number): Point => ({ lat: p.lat + m * M, lon: p.lon });

const quad: Area = {
  kind: "quad",
  corners: [
    { lat: 10.7721, lon: 106.6602 },
    { lat: 10.7721, lon: 106.66294636 },
    { lat: 10.77389864, lon: 106.66340408 },
    { lat: 10.77389864, lon: 106.66065773 },
  ],
};

describe("circle boundary", () => {
  it.each([
    [10, "INSIDE"],
    [10.005, "INSIDE"],
    [10.6, "OUTSIDE"],
    [9, "INSIDE"],
  ])("point at %f m from the centre is %s", (m, expected) => {
    expect(check(north(C, m), circle)).toBe(expected);
  });
});

describe("quad boundary", () => {
  it("vertex is INSIDE", () => {
    expect(check(quad.kind === "quad" ? quad.corners[2]! : C, quad)).toBe("INSIDE");
  });

  it("edge midpoint is INSIDE", () => {
    if (quad.kind !== "quad") throw new Error("quad");
    const [a, b] = [quad.corners[1]!, quad.corners[2]!];
    expect(check({ lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 }, quad)).toBe("INSIDE");
  });

  it("a point 0.7 m outside the south edge is OUTSIDE", () => {
    expect(check(north({ lat: 10.7721, lon: 106.6615 }, -0.7), quad)).toBe("OUTSIDE");
  });

  it("a point 0.005 m outside the south edge is INSIDE", () => {
    expect(check(north({ lat: 10.7721, lon: 106.6615 }, -0.005), quad)).toBe("INSIDE");
  });

  it("a point 0.6 m inside the south edge is INSIDE", () => {
    expect(check(north({ lat: 10.7721, lon: 106.6615 }, 0.6), quad)).toBe("INSIDE");
  });
});

describe("crossing parity (a ray crossing two edges must give OUTSIDE)", () => {
  it("a point 5 m west of the convex quad is OUTSIDE", () => {
    if (quad.kind !== "quad") throw new Error("quad");
    const [a, b] = [quad.corners[0]!, quad.corners[3]!];
    const west = { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 - 5 / (111_195.08 * Math.cos((a.lat * Math.PI) / 180)) };
    expect(check(west, quad)).toBe("OUTSIDE");
  });

  it("a point west of the concave quad, at the notch latitude, is OUTSIDE", () => {
    const concave: Area = {
      kind: "quad",
      corners: [
        { lat: 10.7721, lon: 106.6602 },
        { lat: 10.7721, lon: 106.66294636 },
        { lat: 10.77299932, lon: 106.66157318 },
        { lat: 10.77479796, lon: 106.6602 },
      ],
    };
    expect(check({ lat: 10.77344898, lon: 106.6595 }, concave)).toBe("OUTSIDE");
  });
});

describe("band at 60 N on a slanted edge", () => {
  const corners = [
    { lat: 60.1699, lon: 24.96551902 },
    { lat: 60.1699, lon: 25.0016777 },
    { lat: 60.1788932, lon: 25.02879672 },
    { lat: 60.1788932, lon: 24.9384 },
  ];
  const area: Area = { kind: "quad", corners };
  const [a, b] = [corners[1]!, corners[2]!];
  const mid = { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 };
  const k = Math.cos((mid.lat * Math.PI) / 180);
  // Unit normal in the local metre plane, right of the a-to-b direction, away from the quad.
  const [dx, dy] = [(b.lon - a.lon) * k, b.lat - a.lat];
  const len = Math.hypot(dx, dy);
  const out = (m: number): Point => ({
    lat: mid.lat + (-dx / len) * m * M,
    lon: mid.lon + ((dy / len) * m * M) / k,
  });

  it("0.005 m outside is INSIDE", () => {
    expect(check(out(0.005), area)).toBe("INSIDE");
  });
  it("0.6 m outside is OUTSIDE", () => {
    expect(check(out(0.6), area)).toBe("OUTSIDE");
  });
});

describe("degenerate quads", () => {
  const p = (lat: number, lon: number) => ({ lat, lon });
  it("flags duplicate corners", () => {
    expect(isDegenerate([p(10, 106), p(10, 106), p(10.01, 106.01), p(10, 106.01)])).toBe(true);
  });
  it("flags three collinear corners", () => {
    expect(isDegenerate([p(10, 106), p(10, 106.005), p(10, 106.01), p(10.01, 106.01)])).toBe(true);
  });
  it("accepts a proper quad", () => {
    expect(isDegenerate(quad.kind === "quad" ? quad.corners : [])).toBe(false);
  });
});
