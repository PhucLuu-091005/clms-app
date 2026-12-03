import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import SwaggerParser from "@apidevtools/swagger-parser";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import type { CheckArea, CheckPoint } from "./checker.js";

const path = (p: string) => fileURLToPath(new URL(`../../${p}`, import.meta.url));

interface Example {
  id: string;
  kind_of_case: "clear" | "near" | "boundary";
  point: CheckPoint;
  area: CheckArea;
  expected: "INSIDE" | "OUTSIDE";
  why: string;
}
const examples = JSON.parse(readFileSync(path("docs/checker-examples.json"), "utf8")) as Example[];

const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;

const haversine = (a: CheckPoint, b: CheckPoint) => {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

// Distance from p to segment a-b in a plane centred on p; fine at areas of 5 km or less.
const edgeDistance = (p: CheckPoint, a: CheckPoint, b: CheckPoint) => {
  const xy = (q: CheckPoint) => [R * rad(q.lon - p.lon) * Math.cos(rad(p.lat)), R * rad(q.lat - p.lat)] as const;
  const [ax, ay] = xy(a);
  const [bx, by] = xy(b);
  const len2 = (bx - ax) ** 2 + (by - ay) ** 2;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * (bx - ax) + ay * (by - ay)) / len2));
  return Math.hypot(ax + t * (bx - ax), ay + t * (by - ay));
};

const inPolygon = (p: CheckPoint, c: CheckPoint[]) =>
  c.reduce((inside, a, i) => {
    const b = c[(i + 1) % c.length]!;
    const crosses = a.lat > p.lat !== b.lat > p.lat && p.lon < a.lon + ((p.lat - a.lat) * (b.lon - a.lon)) / (b.lat - a.lat);
    return crosses ? !inside : inside;
  }, false);

// Returns the distance to the boundary in metres and whether the point is strictly inside.
const measure = (p: CheckPoint, area: CheckArea) => {
  if (area.kind === "circle") {
    const d = haversine(area.center, p);
    return { distance: Math.abs(d - area.radius_m), inside: d < area.radius_m };
  }
  const c = area.corners;
  return { distance: Math.min(...c.map((a, i) => edgeDistance(p, a, c[(i + 1) % 4]!))), inside: inPolygon(p, c) };
};

describe("docs/checker-examples.json", () => {
  it("has 20 examples with unique ids", () => {
    expect(examples).toHaveLength(20);
    expect(new Set(examples.map((e) => e.id)).size).toBe(20);
  });

  it("has 12 clear, 4 near and 4 boundary cases", () => {
    const count = (k: string) => examples.filter((e) => e.kind_of_case === k).length;
    expect([count("clear"), count("near"), count("boundary")]).toEqual([12, 4, 4]);
  });

  it("validates every request against CheckRequest", async () => {
    const api = (await SwaggerParser.dereference(path("docs/checker-openapi.yaml"))) as unknown as {
      components: { schemas: Record<string, object> };
    };
    const validate = new Ajv({ strict: false }).compile(api.components.schemas.CheckRequest!);
    for (const e of examples) {
      const request = { request_id: e.id, spec_version: 1, point: e.point, area: e.area };
      expect(validate(request), `${e.id}: ${JSON.stringify(validate.errors)}`).toBe(true);
      expect(e.why, e.id).not.toBe("");
    }
  });

  it("matches the reference answer and distance class of every example", () => {
    for (const e of examples) {
      const { distance, inside } = measure(e.point, e.area);
      // Rule D64-4: a point within 0.01 m of the boundary counts as INSIDE.
      expect(distance <= 0.01 || inside ? "INSIDE" : "OUTSIDE", `${e.id} expected`).toBe(e.expected);
      if (e.kind_of_case === "clear") expect(distance, `${e.id} clear`).toBeGreaterThanOrEqual(5);
      if (e.kind_of_case === "near") expect(distance, `${e.id} near`).toBeGreaterThanOrEqual(0.5);
      if (e.kind_of_case === "near") expect(distance, `${e.id} near`).toBeLessThanOrEqual(2);
      if (e.kind_of_case === "boundary") expect(distance, `${e.id} boundary`).toBeLessThanOrEqual(0.01);
    }
  });

  it("covers a clockwise quad, a 5 km quad edge and a 5 km circle at high latitude", () => {
    const signedArea = (c: CheckPoint[]) => c.reduce((sum, a, i) => sum + (a.lon * c[(i + 1) % 4]!.lat - c[(i + 1) % 4]!.lon * a.lat), 0);
    const quads = examples.flatMap((e) => (e.area.kind === "quad" ? [e.area.corners] : []));
    expect(quads.some((c) => signedArea(c) < 0)).toBe(true);
    const longestSide = (c: CheckPoint[]) => Math.max(...c.map((a, i) => haversine(a, c[(i + 1) % 4]!)));
    expect(quads.some((c) => c[0]!.lat > 60 && longestSide(c) > 4900)).toBe(true);
    expect(examples.some((e) => e.area.kind === "circle" && e.area.radius_m === 5000 && e.area.center.lat > 60 && e.kind_of_case === "near")).toBe(true);
  });

  it("lists every example id, point and expected value in docs/checker-spec.md", () => {
    const rows = readFileSync(path("docs/checker-spec.md"), "utf8").split("\n");
    for (const e of examples) {
      const row = rows.find((r) => r.startsWith(`| ${e.id} |`));
      expect(row, e.id).toBeDefined();
      expect(row, e.id).toContain(`| ${e.point.lat}, ${e.point.lon} | ${e.expected} |`);
    }
  });

  it("accepts spec_version 1 only", async () => {
    const api = (await SwaggerParser.dereference(path("docs/checker-openapi.yaml"))) as unknown as {
      components: { schemas: Record<string, { properties: { spec_version: object } }> };
    };
    for (const name of ["CheckRequest", "CheckResponse"]) {
      expect(api.components.schemas[name]!.properties.spec_version, name).toMatchObject({ enum: [1] });
    }
  });
});
