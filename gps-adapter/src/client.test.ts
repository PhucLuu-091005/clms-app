import type http from "node:http";
import { describe, expect, it } from "vitest";
import { fetchFix } from "./client.ts";
import { fakeCloud, json } from "./fake-cloud.ts";

const FIX = { device_id: "kid-1", lat: 10.77, lon: 106.66, recorded_at: "2026-12-03T01:02:03Z" };

const after = (ms: number, fn: () => void) => setTimeout(fn, ms).unref();

async function timed(baseUrl: string, deviceId = "kid-1") {
  const start = performance.now();
  const result = await fetchFix(baseUrl, deviceId);
  return { result, wall: performance.now() - start };
}

describe("fetchFix", () => {
  it("returns the fix from GET /devices/:id/latest", async () => {
    const cloud = await fakeCloud((_n, res) => json(res, 200, { ...FIX, extra: "dropped" }));
    const { result } = await timed(cloud.url);
    expect(result).toMatchObject({ status: "OK", fix: FIX, attempts: 1 });
    expect(cloud.paths).toEqual(["/devices/kid-1/latest"]);
  });

  it("AC1: a 1 s slow cloud gives TIMEOUT within 650 ms after 2 attempts", async () => {
    const cloud = await fakeCloud((_n, res) => after(1000, () => json(res, 200, FIX)));
    const { result, wall } = await timed(cloud.url);
    expect(result.status).toBe("TIMEOUT");
    expect(result.fix).toBeUndefined();
    expect(result.attempts).toBe(2);
    expect(cloud.hits).toBe(2);
    expect(result.elapsed_ms).toBeGreaterThanOrEqual(500);
    expect(result.elapsed_ms).toBeLessThanOrEqual(650);
    expect(wall).toBeLessThanOrEqual(650);
  });

  it("retries a slow first attempt and returns OK within 600 ms", async () => {
    const cloud = await fakeCloud((n, res) => (n === 1 ? after(1000, () => json(res, 200, FIX)) : json(res, 200, FIX)));
    const { result, wall } = await timed(cloud.url);
    expect(result).toMatchObject({ status: "OK", fix: FIX, attempts: 2 });
    expect(result.elapsed_ms).toBeGreaterThanOrEqual(350);
    expect(wall).toBeLessThanOrEqual(600);
  });

  it("retries a 500 once, then returns UPSTREAM_ERROR", async () => {
    const cloud = await fakeCloud((_n, res) => json(res, 500, { error: "boom" }));
    const { result } = await timed(cloud.url);
    expect(result).toMatchObject({ status: "UPSTREAM_ERROR", attempts: 2 });
    expect(result.fix).toBeUndefined();
    expect(cloud.hits).toBe(2);
  });

  it("accepts recorded_at with fractional seconds", async () => {
    const fix = { ...FIX, recorded_at: "2026-12-03T01:02:03.456Z" };
    const cloud = await fakeCloud((_n, res) => json(res, 200, fix));
    expect((await timed(cloud.url)).result).toMatchObject({ status: "OK", fix });
  });

  it("AC1: a body that stalls after the headers gives TIMEOUT within 650 ms", async () => {
    const cloud = await fakeCloud((_n, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{");
    });
    const { result, wall } = await timed(cloud.url);
    expect(result).toMatchObject({ status: "TIMEOUT", attempts: 2 });
    expect(wall).toBeLessThanOrEqual(650);
  });

  it("matches the device_id without regard to case", async () => {
    const cloud = await fakeCloud((_n, res) => json(res, 200, FIX));
    expect((await timed(cloud.url, "KID-1")).result).toMatchObject({ status: "OK", fix: FIX });
  });

  it("returns BAD_RESPONSE for a content-length above 64 KB", async () => {
    const big = JSON.stringify({ ...FIX, pad: "x".repeat(70_000) });
    const cloud = await fakeCloud((_n, res) => res.writeHead(200, { "content-length": Buffer.byteLength(big) }).end(big));
    expect((await timed(cloud.url)).result).toMatchObject({ status: "BAD_RESPONSE", attempts: 2 });
  });

  it("stops reading a chunked body after 64 KB", async () => {
    const cloud = await fakeCloud((_n, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(`{"pad":"${"x".repeat(70_000)}`);
    });
    const { result, wall } = await timed(cloud.url);
    expect(result).toMatchObject({ status: "BAD_RESPONSE", attempts: 2 });
    expect(wall).toBeLessThan(300);
  });

  it("returns OK when the retry after a 500 succeeds", async () => {
    const cloud = await fakeCloud((n, res) => json(res, n === 1 ? 500 : 200, FIX));
    expect((await timed(cloud.url)).result).toMatchObject({ status: "OK", fix: FIX, attempts: 2 });
  });

  it.each([
    ["HTML", (res: http.ServerResponse) => res.writeHead(200, { "content-type": "text/html" }).end("<html>oops</html>")],
    ["non-numeric lat", (res: http.ServerResponse) => json(res, 200, { ...FIX, lat: "x" })],
    ["missing lon", (res: http.ServerResponse) => json(res, 200, { ...FIX, lon: undefined })],
    ["missing recorded_at", (res: http.ServerResponse) => json(res, 200, { ...FIX, recorded_at: undefined })],
    ["unparseable recorded_at", (res: http.ServerResponse) => json(res, 200, { ...FIX, recorded_at: "garbage" })],
    ["recorded_at without Z", (res: http.ServerResponse) => json(res, 200, { ...FIX, recorded_at: "2026-12-03T01:02:03" })],
    ["recorded_at with an offset", (res: http.ServerResponse) => json(res, 200, { ...FIX, recorded_at: "2026-12-03T08:02:03+07:00" })],
    ["impossible recorded_at", (res: http.ServerResponse) => json(res, 200, { ...FIX, recorded_at: "2026-13-45T99:99:99Z" })],
    ["another device_id", (res: http.ServerResponse) => json(res, 200, { ...FIX, device_id: "kid-2" })],
    ["JSON null", (res: http.ServerResponse) => json(res, 200, null)],
  ])("returns BAD_RESPONSE and no fix for %s", async (_name, reply) => {
    const cloud = await fakeCloud((_n, res) => reply(res));
    const { result } = await timed(cloud.url);
    expect(result).toMatchObject({ status: "BAD_RESPONSE", attempts: 2 });
    expect(result.fix).toBeUndefined();
  });

  it("returns NOT_FOUND on 404 without a retry", async () => {
    const cloud = await fakeCloud((_n, res) => json(res, 404, { error: "unknown device" }));
    const { result } = await timed(cloud.url);
    expect(result).toMatchObject({ status: "NOT_FOUND", attempts: 1 });
    expect(cloud.hits).toBe(1);
  });

  it("returns UPSTREAM_ERROR fast when the connection is refused", async () => {
    const { result, wall } = await timed("http://127.0.0.1:1");
    expect(result).toMatchObject({ status: "UPSTREAM_ERROR", attempts: 2 });
    expect(wall).toBeLessThan(300);
  });

  it("encodes the device id into one path segment", async () => {
    const cloud = await fakeCloud((_n, res) => json(res, 200, { ...FIX, device_id: "a/b c" }));
    const { result } = await timed(`${cloud.url}/`, "a/b c");
    expect(result.status).toBe("OK");
    expect(cloud.paths).toEqual(["/devices/a%2Fb%20c/latest"]);
  });
});
