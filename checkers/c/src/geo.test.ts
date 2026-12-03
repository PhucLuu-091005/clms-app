import { describe, expect, it } from "vitest";
import { checkCircle, checkQuad, isDegenerateQuad, type LatLon } from "./geo.ts";

const R = 6371008.8;
const M_PER_DEG = (R * Math.PI) / 180;
const centre: LatLon = { lat: 10.7721, lon: 106.6602 };
const north = (p: LatLon, m: number): LatLon => ({ lat: p.lat + m / M_PER_DEG, lon: p.lon });

describe("checkCircle", () => {
  it.each([
    ["at the radius", 300, "INSIDE"],
    ["0.005 m outside (inside the band)", 300.005, "INSIDE"],
    ["0.6 m outside", 300.6, "OUTSIDE"],
    ["1 m inside", 299, "INSIDE"],
  ])("point %s", (_name, metres, expected) => {
    expect(checkCircle(north(centre, metres), centre, 300)).toBe(expected);
  });
});

const quad: LatLon[] = [
  { lat: 10.7721, lon: 106.6602 },
  { lat: 10.7721, lon: 106.66294636 },
  { lat: 10.77389864, lon: 106.66340408 },
  { lat: 10.77389864, lon: 106.66065773 },
];

describe("checkQuad", () => {
  it("accepts a vertex", () => expect(checkQuad(quad[2]!, quad)).toBe("INSIDE"));
  it("accepts an edge midpoint", () => {
    const [a, b] = [quad[1]!, quad[2]!];
    expect(checkQuad({ lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 }, quad)).toBe("INSIDE");
  });
  it("rejects a point 0.6 m outside the south edge", () => {
    expect(checkQuad({ lat: 10.7721 - 0.6 / M_PER_DEG, lon: 106.661 }, quad)).toBe("OUTSIDE");
  });
  it("accepts a point 0.005 m outside the south edge", () => {
    expect(checkQuad({ lat: 10.7721 - 0.005 / M_PER_DEG, lon: 106.661 }, quad)).toBe("INSIDE");
  });
  it("gives the same answer for either corner order", () => {
    const p = { lat: 10.773, lon: 106.6618 };
    expect(checkQuad(p, [...quad].reverse())).toBe(checkQuad(p, quad));
  });
});

describe("checkQuad band at 60 N", () => {
  const q: LatLon[] = [
    { lat: 60.1699, lon: 24.9384 },
    { lat: 60.1699, lon: 25.0288 },
    { lat: 60.1789, lon: 25.0388 },
    { lat: 60.1789, lon: 24.9484 },
  ];
  // Offset from the midpoint of the slanted east edge along its outward normal, in the local plane.
  const outside = (m: number): LatLon => {
    const [b, c] = [q[1]!, q[2]!];
    const mid = { lat: (b.lat + c.lat) / 2, lon: (b.lon + c.lon) / 2 };
    const k = Math.cos(mid.lat * (Math.PI / 180));
    const [dx, dy] = [(c.lon - b.lon) * k, c.lat - b.lat];
    const len = Math.hypot(dx, dy);
    return { lat: mid.lat - (dx / len) * (m / M_PER_DEG), lon: mid.lon + ((dy / len) * (m / M_PER_DEG)) / k };
  };
  it.each([
    [0.005, "INSIDE"],
    [0.009, "INSIDE"],
    [0.6, "OUTSIDE"],
  ])("point %s m outside a slanted edge", (m, expected) => {
    expect(checkQuad(outside(m), q)).toBe(expected);
  });
});

describe("isDegenerateQuad", () => {
  it("accepts a normal quad", () => expect(isDegenerateQuad(quad)).toBe(false));
  it("flags a duplicate corner", () => expect(isDegenerateQuad([quad[0]!, quad[0]!, quad[2]!, quad[3]!])).toBe(true));
  it("flags a collinear corner", () => {
    const mid = { lat: 10.7721, lon: (106.6602 + 106.66294636) / 2 };
    expect(isDegenerateQuad([quad[0]!, mid, quad[1]!, quad[3]!])).toBe(true);
  });
});
