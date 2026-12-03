import { describe, expect, it } from "vitest";
import type { Point } from "../../shared/src/api.js";
import { R, isDegenerate, isSelfCrossing, longestSpan, quadArea, segmentsIntersect } from "./geometry.js";

const deg = (m: number) => ((m / R) * 180) / Math.PI;
const p = (lat: number, lon: number): Point => ({ lat, lon });
const [a, b, c, d] = [p(10.77, 106.66), p(10.77, 106.661), p(10.771, 106.661), p(10.771, 106.66)];

describe("segmentsIntersect in the (lon, lat) plane", () => {
  it("finds a proper crossing", () => {
    expect(segmentsIntersect(a, c, b, d)).toBe(true);
  });

  it("counts a touch as an intersection", () => {
    expect(segmentsIntersect(a, b, p(10.77, 106.6605), c)).toBe(true);
    expect(segmentsIntersect(a, b, b, c)).toBe(true);
  });

  it("counts collinear overlap and not collinear separation", () => {
    expect(segmentsIntersect(a, p(10.77, 106.6608), p(10.77, 106.6602), b)).toBe(true);
    expect(segmentsIntersect(a, p(10.77, 106.6604), p(10.77, 106.6606), b)).toBe(false);
  });

  it("separates parallel edges", () => {
    expect(segmentsIntersect(a, b, d, c)).toBe(false);
  });
});

describe("quad checks", () => {
  it("flags the bow-tie", () => {
    expect(isSelfCrossing([a, c, b, d])).toBe(true);
    expect(isSelfCrossing([a, b, d, c])).toBe(true);
    expect(isDegenerate([a, c, b, d])).toBe(false);
  });

  it("flags a corner that touches the opposite edge", () => {
    const touching = [a, b, p(10.771, 106.661), p(10.77, 106.6605)];
    expect(isSelfCrossing(touching)).toBe(true);
    expect(isDegenerate(touching)).toBe(true);
  });

  it("accepts a concave simple quad and both orientations", () => {
    const notch = [p(10.7721, 106.6602), p(10.7721, 106.66294636), p(10.77299932, 106.66157318), p(10.77479796, 106.6602)];
    for (const q of [[a, b, c, d], [d, c, b, a], notch, [...notch].reverse()]) {
      expect(isSelfCrossing(q)).toBe(false);
      expect(isDegenerate(q)).toBe(false);
    }
  });

  it("flags a duplicate corner", () => {
    expect(isDegenerate([a, a, c, d])).toBe(true);
    expect(isDegenerate([a, b, a, d])).toBe(true);
  });

  it("flags three collinear corners, also within 1 cm of a line", () => {
    expect(isDegenerate([a, p(10.77, 106.6605), b, c])).toBe(true);
    expect(isDegenerate([a, p(10.77 + deg(0.005), 106.6605), b, c])).toBe(true);
    expect(isDegenerate([a, p(10.77 + deg(0.05), 106.6605), b, c])).toBe(false);
  });

  it("measures the longest side or diagonal in metres", () => {
    const span = (m: number) => longestSpan([a, p(10.77 + deg(m / 2), 106.6601), p(10.77 + deg(m), 106.66), p(10.77 + deg(m / 2), 106.6599)]);
    expect(span(5000)).toBeCloseTo(5000, 3);
    expect(span(5000)).toBeLessThanOrEqual(5000.000001);
    expect(span(5001)).toBeGreaterThan(5000.9);
  });

  it("scales longitude by cos of the mean latitude", () => {
    const east = longestSpan([p(60, 0), p(60, deg(1000) * 2), p(60 + deg(1), deg(1000) * 2), p(60 + deg(1), 0)]);
    expect(east).toBeCloseTo(1000, 1);
  });

  it("makes an antimeridian quad too large", () => {
    expect(longestSpan([p(0, 179.99), p(0, -179.99), p(0.01, -179.99), p(0.01, 179.99)])).toBeGreaterThan(5000);
  });

  it("measures the quad area in square metres in either orientation", () => {
    const sq = [p(10.77, 106.66), p(10.77, 106.66 + deg(20) / Math.cos((10.77 * Math.PI) / 180)), p(10.77 + deg(20), 106.66 + deg(20) / Math.cos((10.77 * Math.PI) / 180)), p(10.77 + deg(20), 106.66)];
    expect(quadArea(sq)).toBeCloseTo(400, 0);
    expect(quadArea([...sq].reverse())).toBeCloseTo(400, 0);
  });
});
