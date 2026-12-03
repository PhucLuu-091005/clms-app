import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import SwaggerParser from "@apidevtools/swagger-parser";
import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const path = (p: string) => fileURLToPath(new URL(p, root));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Doc = {
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
  components: { schemas: Record<string, Json> };
};
const load = (file: string) => SwaggerParser.parse(path(file)) as unknown as Promise<Doc>;
const exportedTypes = (file: string) =>
  [...readFileSync(path(file), "utf8").matchAll(/^export (?:type|interface) (\w+)/gm)].map((m) => m[1]);

describe("docs/openapi.yaml", () => {
  it("is a valid OpenAPI 3 document", async () => {
    await expect(SwaggerParser.validate(path("docs/openapi.yaml"))).resolves.toBeTruthy();
  });

  it("has the paths of every resource", async () => {
    const { paths } = await load("docs/openapi.yaml");
    const ops = Object.entries(paths).flatMap(([p, item]) => Object.keys(item).map((m) => `${m.toUpperCase()} ${p}`));
    expect(ops).toEqual(
      expect.arrayContaining([
        "POST /auth/register", "POST /auth/login", "POST /auth/logout", "GET /auth/me",
        "GET /children", "POST /children", "GET /children/{childId}", "PUT /children/{childId}/device",
        "GET /children/{childId}/area", "PUT /children/{childId}/area",
        "GET /children/{childId}/monitoring", "PUT /children/{childId}/monitoring",
        "GET /children/{childId}/status", "GET /children/{childId}/alerts",
        "POST /alerts/{alertId}/ack", "GET /health",
      ]),
    );
  });

  it("documents 401 and 404 on every {childId} operation", async () => {
    const { paths } = await load("docs/openapi.yaml");
    const childOps = Object.entries(paths).filter(([p]) => p.includes("{childId}"));
    expect(childOps.length).toBeGreaterThan(0);
    for (const [p, item] of childOps) {
      for (const [method, op] of Object.entries(item).filter(([k]) => k !== "parameters")) {
        expect(Object.keys(op.responses), `${method} ${p}`).toEqual(expect.arrayContaining(["401", "404"]));
      }
    }
  });

  it("constrains the area like the database", async () => {
    const { schemas } = (await load("docs/openapi.yaml")).components;
    expect(schemas.CircleArea.properties.radius_m).toMatchObject({ minimum: 10, maximum: 5000 });
    expect(schemas.QuadArea.properties.corners).toMatchObject({ minItems: 4, maxItems: 4 });
    expect(schemas.Point.properties.lat).toMatchObject({ minimum: -90, maximum: 90 });
    expect(schemas.Point.properties.lon).toMatchObject({ minimum: -180, maximum: 180 });
  });

  it("uses the database enums", async () => {
    const { schemas } = (await load("docs/openapi.yaml")).components;
    expect(schemas.AlertStatus.enum).toEqual(["PENDING", "DELIVERED", "ACKED", "CANCELLED"]);
    expect(schemas.AlertType.enum).toEqual(["OUT_OF_AREA", "SIGNAL_LOST", "MONITORING_FAULT"]);
    expect(schemas.DecisionResult.enum).toEqual(["INSIDE", "OUTSIDE", "UNKNOWN"]);
  });

  it("has a schema for every type in shared/src/api.ts and the reverse", async () => {
    const { schemas } = (await load("docs/openapi.yaml")).components;
    expect(exportedTypes("shared/src/api.ts").sort()).toEqual(Object.keys(schemas).sort());
  });
});

describe("docs/checker-openapi.yaml", () => {
  it("is a valid OpenAPI 3 document", async () => {
    await expect(SwaggerParser.validate(path("docs/checker-openapi.yaml"))).resolves.toBeTruthy();
  });

  it("has POST /check and GET /health", async () => {
    const { paths } = await load("docs/checker-openapi.yaml");
    expect(Object.keys(paths["/check"] ?? {})).toEqual(["post"]);
    expect(Object.keys(paths["/health"] ?? {})).toEqual(["get"]);
  });

  it("answers only INSIDE or OUTSIDE", async () => {
    const { schemas } = (await load("docs/checker-openapi.yaml")).components;
    expect(schemas.CheckResult.enum).toEqual(["INSIDE", "OUTSIDE"]);
  });

  it("does not reference another file", () => {
    const refs = [...readFileSync(path("docs/checker-openapi.yaml"), "utf8").matchAll(/\$ref:\s*["']?([^"'\s]+)/g)];
    expect(refs.filter((m) => !m[1]?.startsWith("#"))).toEqual([]);
  });

  it("has a schema for every type in shared/src/checker.ts and the reverse", async () => {
    const { schemas } = (await load("docs/checker-openapi.yaml")).components;
    expect(exportedTypes("shared/src/checker.ts").sort()).toEqual(Object.keys(schemas).sort());
  });
});
