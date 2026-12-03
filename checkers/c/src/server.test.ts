import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { createChecker } from "./server.ts";

type Example = { id: string; point: unknown; area: unknown; expected: string };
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
  const { port } = server.address() as AddressInfo;
  return (method: string, path: string, body?: string) =>
    new Promise<{ status: number; body: Record<string, unknown> | undefined }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : undefined }));
      });
      req.on("error", reject);
      req.end(body);
    });
}

const square = [
  { lat: 10.7721, lon: 106.6602 },
  { lat: 10.7721, lon: 106.6629 },
  { lat: 10.7739, lon: 106.6629 },
  { lat: 10.7739, lon: 106.6602 },
];
const valid = {
  request_id: "r1",
  spec_version: 1,
  point: { lat: 10.7721, lon: 106.6602 },
  area: { kind: "circle", center: { lat: 10.7721, lon: 106.6602 }, radius_m: 200 },
};

describe("docs/checker-examples.json", () => {
  it("has 20 examples", () => expect(examples).toHaveLength(20));
  it.each(examples.map((e) => [e.id, e] as const))("%s answers as expected within 200 ms", async (id, e) => {
    const call = await start();
    const t0 = performance.now();
    const res = await call("POST", "/check", JSON.stringify({ request_id: id, spec_version: 1, point: e.point, area: e.area }));
    expect(performance.now() - t0, `${id} took too long`).toBeLessThan(200);
    expect(res.status, id).toBe(200);
    expect(res.body, id).toEqual({ request_id: id, spec_version: 1, result: e.expected });
  });
});

describe("routes", () => {
  it("answers /health", async () => {
    expect(await (await start())("GET", "/health")).toEqual({ status: 200, body: { status: "ok" } });
  });
  it("answers 404 for another path", async () => {
    expect((await (await start())("GET", "/nope")).status).toBe(404);
  });
  it.each([
    ["GET", "/check"],
    ["POST", "/health"],
  ])("answers 405 for %s %s", async (method, path) => {
    expect((await (await start())(method, path)).status).toBe(405);
  });
});

describe("validation", () => {
  const bad: [string, string][] = [
    ["non-JSON", "{nope"],
    ["an array body", "[]"],
    ["a missing point", JSON.stringify({ ...valid, point: undefined })],
    ["a string latitude", JSON.stringify({ ...valid, point: { lat: "10", lon: 106 } })],
    ["a latitude above 90", JSON.stringify({ ...valid, point: { lat: 91, lon: 106 } })],
    ["a longitude below -180", JSON.stringify({ ...valid, point: { lat: 10, lon: -181 } })],
    ["an Infinity number", JSON.stringify(valid).replace('"radius_m":200', '"radius_m":1e999')],
    ["spec_version 2", JSON.stringify({ ...valid, spec_version: 2 })],
    ["a non-string request_id", JSON.stringify({ ...valid, request_id: 5 })],
    ["a radius below 10", JSON.stringify({ ...valid, area: { ...valid.area, radius_m: 9 } })],
    ["a radius above 5000", JSON.stringify({ ...valid, area: { ...valid.area, radius_m: 5001 } })],
    ["an unknown area kind", JSON.stringify({ ...valid, area: { kind: "star" } })],
    ["a quad with 3 corners", JSON.stringify({ ...valid, area: { kind: "quad", corners: square.slice(0, 3) } })],
    ["a duplicate corner", JSON.stringify({ ...valid, area: { kind: "quad", corners: [square[0], square[0], square[2], square[3]] } })],
    [
      "a collinear corner",
      JSON.stringify({ ...valid, area: { kind: "quad", corners: [square[0], { lat: 10.7721, lon: 106.6615 }, square[1], square[3]] } }),
    ],
  ];
  it.each(bad)("answers 400 for %s", async (_name, body) => {
    const res = await (await start())("POST", "/check", body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "BAD_REQUEST", reason: expect.any(String) });
  });

  it.each([
    [0.02, 200],
    [0.005, 400],
  ])("a corner %s m off the line of two others answers %s", async (offsetM, status) => {
    const corners = [
      { lat: 10.7721, lon: 106.6602 },
      { lat: 10.7721 + offsetM / 111194.93, lon: 106.6615 },
      { lat: 10.7721, lon: 106.6629 },
      { lat: 10.7739, lon: 106.6615 },
    ];
    const res = await (await start())("POST", "/check", JSON.stringify({ ...valid, area: { kind: "quad", corners } }));
    expect(res.status).toBe(status);
  });

  it("ignores extra properties", async () => {
    const res = await (await start())("POST", "/check", JSON.stringify({ ...valid, extra: 1 }));
    expect(res.body?.result).toBe("INSIDE");
  });

  it("answers 413 for a body above 16 KB", async () => {
    const res = await (await start())("POST", "/check", JSON.stringify({ ...valid, pad: "x".repeat(17000) }));
    expect(res.status).toBe(413);
  });
});
