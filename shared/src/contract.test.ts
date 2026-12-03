import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import SwaggerParser from "@apidevtools/swagger-parser";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import type { Alert, AreaConfig, AreaValidationReason, ChildStatus } from "./api.js";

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

  it("documents 429 on every operation except /health and 503 on every database write", async () => {
    const { paths } = await load("docs/openapi.yaml");
    for (const [p, item] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(item).filter(([k]) => k !== "parameters")) {
        const codes = Object.keys(op.responses);
        if (p !== "/health") expect(codes, `${method} ${p}`).toContain("429");
        const writes = method !== "get" && !p.startsWith("/auth/log");
        if (writes) expect(codes, `${method} ${p}`).toContain("503");
      }
    }
  });

  it("documents 503 on the auth reads and INTERNAL among the error codes", async () => {
    const { paths, components } = await load("docs/openapi.yaml");
    expect(Object.keys(paths["/auth/login"]?.post?.responses ?? {})).toContain("503");
    expect(Object.keys(paths["/auth/me"]?.get?.responses ?? {})).toContain("503");
    expect(components.schemas.ErrorCode.enum).toContain("INTERNAL");
  });

  it("documents 503 on the area read", async () => {
    const { paths } = await load("docs/openapi.yaml");
    expect(Object.keys(paths["/children/{childId}/area"]?.get?.responses ?? {})).toContain("503");
  });

  it("documents 409 on the alert ack", async () => {
    const { paths } = await load("docs/openapi.yaml");
    expect(Object.keys(paths["/alerts/{alertId}/ack"]?.post?.responses ?? {})).toContain("409");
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
    const sql = readFileSync(path("server/db/migrations/001_init.sql"), "utf8");
    const dbEnum = (column: string) => {
      const list = new RegExp(`\\b${column}\\s+text\\b[^,]*?CHECK \\(${column} IN \\(([^)]*)\\)`).exec(sql)?.[1];
      return [...(list ?? "").matchAll(/'(\w+)'/g)].map((m) => m[1]);
    };
    expect(schemas.AlertStatus.enum).toEqual(dbEnum("status"));
    expect(schemas.AlertType.enum).toEqual(dbEnum("type"));
    expect(schemas.DecisionResult.enum).toEqual(dbEnum("result"));
    expect(dbEnum("result")).toHaveLength(3);
  });

  it("maps the Area discriminator to the kind values", async () => {
    const { schemas } = (await load("docs/openapi.yaml")).components;
    const mapping = schemas.Area.discriminator.mapping;
    expect(Object.keys(mapping).sort()).toEqual(["circle", "quad"]);
    expect(mapping).toEqual({ circle: "#/components/schemas/CircleArea", quad: "#/components/schemas/QuadArea" });
    expect([schemas.CircleArea.properties.kind.enum[0], schemas.QuadArea.properties.kind.enum[0]]).toEqual(["circle", "quad"]);
  });

  it("lists every area 400 reason and returns it in the area PUT details", async () => {
    const reasons: AreaValidationReason[] = [
      "RADIUS_RANGE", "COORD_RANGE", "NOT_FINITE", "QUAD_CORNERS", "QUAD_SELF_CROSSING", "QUAD_DEGENERATE", "AREA_TOO_LARGE", "AREA_TOO_SMALL", "KIND",
    ];
    const doc = (await SwaggerParser.dereference(path("docs/openapi.yaml"))) as unknown as Doc;
    expect(doc.components.schemas.AreaValidationReason.enum).toEqual(reasons);
    const res = doc.paths["/children/{childId}/area"]!.put!.responses["400"] as Json;
    const err = new Ajv({ strict: false }).compile(res.content["application/json"].schema);
    const body = (reason: string) => ({ code: "VALIDATION", message: "x", details: { field: "corners", reason } });
    for (const r of reasons) expect(err(body(r)), r).toBe(true);
    expect(err(body("TOO_BIG"))).toBe(false);
  });

  it("limits the password to the 72 bytes bcrypt reads", async () => {
    const { schemas } = (await load("docs/openapi.yaml")).components;
    expect(schemas.Credentials.properties.password.maxLength).toBe(72);
  });

  it("limits the child name and the device id", async () => {
    const { schemas } = (await load("docs/openapi.yaml")).components;
    expect(schemas.CreateChildRequest.properties.name.maxLength).toBe(100);
    expect(schemas.LinkDeviceRequest.properties.external_id).toMatchObject({ maxLength: 64, pattern: "^[A-Za-z0-9._-]+$" });
  });

  it("has a schema for every type in shared/src/api.ts and the reverse", async () => {
    const { schemas } = (await load("docs/openapi.yaml")).components;
    expect(exportedTypes("shared/src/api.ts").sort()).toEqual(Object.keys(schemas).sort());
  });
});

describe("typed fixtures match the response schemas", () => {
  const compile = async (name: string) => {
    const { schemas } = ((await SwaggerParser.dereference(path("docs/openapi.yaml"))) as unknown as Doc).components;
    return new Ajv({ strict: false }).compile(schemas[name]);
  };
  const status = (over: Partial<ChildStatus>): ChildStatus => ({
    monitoring_enabled: true,
    decision: "INSIDE",
    decided_at: "2026-12-10T08:00:00Z",
    fix: { lat: 10.77, lon: 106.66 },
    fix_recorded_at: "2026-12-10T08:00:00Z",
    fix_age_s: 3,
    stale: false,
    reason: null,
    ...over,
  });
  const fresh = status({});
  const unknown = (reason: ChildStatus["reason"], over: Partial<ChildStatus> = {}) =>
    status({ decision: "UNKNOWN", reason, ...over });

  it("accepts the documented null cases", async () => {
    const area = await compile("AreaConfig");
    const none: AreaConfig = { config_version: 0, area: null };
    const quad: AreaConfig = {
      config_version: 2,
      area: { kind: "quad", corners: [{ lat: 1, lon: 1 }, { lat: 1, lon: 2 }, { lat: 2, lon: 2 }, { lat: 2, lon: 1 }] },
    };
    expect(area(none), JSON.stringify(area.errors)).toBe(true);
    expect(area(quad), JSON.stringify(area.errors)).toBe(true);

    const alert = await compile("Alert");
    const pending: Alert = {
      id: "6f1b3a52-8d3e-4c55-9d0e-0a2d3f4b5c6d",
      child_id: "0b6d6f0e-3b1a-4a52-8f6c-2f1d3c4b5a69",
      type: "OUT_OF_AREA",
      status: "PENDING",
      created_at: "2026-12-10T08:00:00Z",
      delivered_at: null,
      acked_at: null,
    };
    expect(alert(pending), JSON.stringify(alert.errors)).toBe(true);

    const st = await compile("ChildStatus");
    const beforeFirst = status({ decision: null, decided_at: null, fix: null, fix_recorded_at: null, fix_age_s: null });
    for (const ok of [fresh, beforeFirst, unknown("STALE_FIX", { stale: true, fix_age_s: 61 })]) {
      expect(st(ok), JSON.stringify(st.errors)).toBe(true);
    }
  });

  it("refuses INSIDE or OUTSIDE on old data, with monitoring off or without a fix (SAF-1)", async () => {
    const st = await compile("ChildStatus");
    const bad = [
      status({ stale: true, fix_age_s: 600 }),
      status({ decision: "OUTSIDE", stale: true, fix_age_s: 61 }),
      status({ monitoring_enabled: false }),
      status({ fix: null }),
      unknown(null),
    ];
    for (const b of bad) expect(st(b), JSON.stringify(b)).toBe(false);
  });

  it("limits reason to the documented codes", async () => {
    const st = await compile("ChildStatus");
    for (const r of ["STALE_FIX", "GPS_UNAVAILABLE", "INVALID_FIX", "NO_MAJORITY", "NO_AREA", "MONITORING_OFF"] as const) {
      expect(st(unknown(r)), r).toBe(true);
    }
    expect(st(unknown("because" as ChildStatus["reason"]))).toBe(false);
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

  it("maps each CheckArea kind to its schema", async () => {
    const { schemas } = (await load("docs/checker-openapi.yaml")).components;
    expect(schemas.CheckArea.discriminator).toEqual({
      propertyName: "kind",
      mapping: { circle: "#/components/schemas/CheckCircle", quad: "#/components/schemas/CheckQuad" },
    });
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
