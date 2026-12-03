import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { fetchFix } from "./client.ts";

const FIX = { device_id: "kid-1", lat: 10.77, lon: 106.66, recorded_at: "2026-12-03T01:02:03Z" };

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

// `reply` runs once per upstream request; `n` counts from 1.
async function fakeCloud(reply: (n: number, res: http.ServerResponse, req: http.IncomingMessage) => void) {
  const fake = { url: "", hits: 0, paths: [] as string[] };
  const server = http.createServer((req, res) => {
    fake.paths.push(req.url ?? "");
    reply(++fake.hits, res, req);
  });
  // Bound to 127.0.0.1, not "::": on macOS another process can hold 127.0.0.1 on the same port and answer instead.
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

const json = (res: http.ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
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

  it("returns OK when the retry after a 500 succeeds", async () => {
    const cloud = await fakeCloud((n, res) => json(res, n === 1 ? 500 : 200, FIX));
    expect((await timed(cloud.url)).result).toMatchObject({ status: "OK", fix: FIX, attempts: 2 });
  });

  it.each([
    ["HTML", (res: http.ServerResponse) => res.writeHead(200, { "content-type": "text/html" }).end("<html>oops</html>")],
    ["non-numeric lat", (res: http.ServerResponse) => json(res, 200, { ...FIX, lat: "x" })],
    ["missing lon", (res: http.ServerResponse) => json(res, 200, { ...FIX, lon: undefined })],
    ["missing recorded_at", (res: http.ServerResponse) => json(res, 200, { ...FIX, recorded_at: undefined })],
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
