import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { createChecker } from "./server.ts";

interface Example {
  id: string;
  point: unknown;
  area: unknown;
  expected: string;
}
const examples: Example[] = JSON.parse(
  readFileSync(new URL("../../../docs/checker-examples.json", import.meta.url), "utf8"),
);

async function start() {
  const server = createChecker();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (path: string, init?: RequestInit) => fetch(base + path, init);
}

const post = (body: string) => ({ method: "POST", body, headers: { "content-type": "application/json" } });
const validRequest = () => ({
  request_id: "r1",
  spec_version: 1,
  point: { lat: 10.7721, lon: 106.6602 },
  area: { kind: "circle", center: { lat: 10.7721, lon: 106.6602 }, radius_m: 200 },
});

describe("examples", () => {
  it("answers all 20 as expected, echoing the ids, in under 200 ms", async () => {
    const call = await start();
    expect(examples).toHaveLength(20);
    for (const ex of examples) {
      const t0 = performance.now();
      const res = await call("/check", post(JSON.stringify({ request_id: ex.id, spec_version: 1, point: ex.point, area: ex.area })));
      const ms = performance.now() - t0;
      expect(res.status, ex.id).toBe(200);
      expect(await res.json(), ex.id).toEqual({ request_id: ex.id, spec_version: 1, result: ex.expected });
      expect(ms, `${ex.id} took ${ms} ms`).toBeLessThan(200);
    }
  });
});

describe("health and routing", () => {
  it("GET /health", async () => {
    const call = await start();
    const res = await call("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("rejects unknown paths and wrong methods", async () => {
    const call = await start();
    expect((await call("/nope")).status).toBe(404);
    expect((await call("/check")).status).toBe(405);
    expect((await call("/health", { method: "POST" })).status).toBe(405);
  });
});

describe("validation (never INSIDE on a rejected request)", () => {
  const quad = [
    { lat: 10, lon: 106 },
    { lat: 10, lon: 106.01 },
    { lat: 10.01, lon: 106.01 },
    { lat: 10.01, lon: 106 },
  ];
  const bad: [string, (r: ReturnType<typeof validRequest>) => unknown][] = [
    ["spec_version 2", (r) => ({ ...r, spec_version: 2 })],
    ["missing area", (r) => ({ ...r, area: undefined })],
    ["missing request_id", (r) => ({ ...r, request_id: undefined })],
    ["radius below 10", (r) => ({ ...r, area: { ...r.area, radius_m: 5 } })],
    ["radius above 5000", (r) => ({ ...r, area: { ...r.area, radius_m: 5001 } })],
    ["lat 91", (r) => ({ ...r, point: { lat: 91, lon: 0 } })],
    ["lon string", (r) => ({ ...r, point: { lat: 1, lon: "2" } })],
    ["unknown kind", (r) => ({ ...r, area: { kind: "hexagon" } })],
    ["three corners", (r) => ({ ...r, area: { kind: "quad", corners: quad.slice(0, 3) } })],
    ["duplicate corners", (r) => ({ ...r, area: { kind: "quad", corners: [quad[0], quad[0], quad[2], quad[3]] } })],
    ["collinear corners", (r) => ({ ...r, area: { kind: "quad", corners: [quad[0], { lat: 10, lon: 106.005 }, quad[1], quad[2]] } })],
    ["array body", () => []],
  ];
  it.each(bad)("400 for %s", async (_name, mutate) => {
    const call = await start();
    const res = await call("/check", post(JSON.stringify(mutate(validRequest()))));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; reason: unknown };
    expect(body.error).toBe("BAD_REQUEST");
    expect(typeof body.reason).toBe("string");
  });

  it.each([
    ["NaN literal", '{"request_id":"r","spec_version":1,"point":{"lat":NaN,"lon":0},"area":{}}'],
    ["Infinity via overflow", JSON.stringify(validRequest()).replace('"lat":10.7721', '"lat":1e999')],
    ["non-JSON", "not json"],
    ["empty", ""],
  ])("400 for %s", async (_name, body) => {
    const call = await start();
    expect((await call("/check", post(body))).status).toBe(400);
  });

  describe("collinearity tolerance of 0.01 m", () => {
    const M = 1 / 111_195.08;
    const withOffset = (m: number) => ({
      ...validRequest(),
      area: {
        kind: "quad",
        corners: [{ lat: 10, lon: 106 }, { lat: 10 + m * M, lon: 106.005 }, { lat: 10, lon: 106.01 }, { lat: 10.01, lon: 106.01 }],
      },
    });
    it("a corner 0.02 m off the line is accepted", async () => {
      const call = await start();
      expect((await call("/check", post(JSON.stringify(withOffset(0.02))))).status).toBe(200);
    });
    it("a corner 0.005 m off the line is rejected", async () => {
      const call = await start();
      expect((await call("/check", post(JSON.stringify(withOffset(0.005))))).status).toBe(400);
    });
  });

  it("413 for a body over 16 KB", async () => {
    const call = await start();
    const res = await call("/check", post(JSON.stringify({ ...validRequest(), pad: "x".repeat(17 * 1024) })));
    expect(res.status).toBe(413);
  });

  it("ignores extra properties", async () => {
    const call = await start();
    const res = await call("/check", post(JSON.stringify({ ...validRequest(), extra: 1 })));
    expect(res.status).toBe(200);
  });
});
