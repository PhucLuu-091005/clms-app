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
