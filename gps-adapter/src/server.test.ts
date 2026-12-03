import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import type { FixResult } from "./client.ts";
import { createAdapter } from "./server.ts";
import { fakeCloud, json } from "./fake-cloud.ts";

const FIX = { device_id: "kid-1", lat: 10.77, lon: 106.66, recorded_at: "2026-12-03T01:02:03Z" };

async function adapter(cloudUrl: string) {
  const server = createAdapter(cloudUrl);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  // node:http sends the path as written; fetch would resolve "." and ".." segments first.
  return (path: string) =>
    new Promise<{ status: number; body: FixResult & { circuit?: string } }>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path }, (res) => {
          let text = "";
          res.setEncoding("utf8").on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
        })
        .on("error", reject);
    });
}

describe("GET /fix/:deviceId", () => {
  it("returns 200 with the fix", async () => {
    const cloud = await fakeCloud((_n, res) => json(res, 200, FIX));
    const { status, body } = await (await adapter(cloud.url))("/fix/kid-1");
    expect(status).toBe(200);
    expect(body).toEqual({ status: "OK", fix: FIX, attempts: 1, elapsed_ms: expect.any(Number) });
  });

  it("returns 200 NOT_FOUND for an unknown device", async () => {
    const cloud = await fakeCloud((_n, res) => json(res, 404, {}));
    const { status, body } = await (await adapter(cloud.url))("/fix/nobody");
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "NOT_FOUND", attempts: 1 });
    expect(body.fix).toBeUndefined();
  });

  it("AC2: after 5 failed calls the 6th returns CIRCUIT_OPEN at once without calling gps-cloud", async () => {
    const cloud = await fakeCloud((_n, res) => json(res, 500, {}));
    const get = await adapter(cloud.url);
    for (let i = 0; i < 5; i++) expect((await get("/fix/kid-1")).body.status).toBe("UPSTREAM_ERROR");
    const hits = cloud.hits;
    const start = performance.now();
    const { status, body } = await get("/fix/kid-1");
    expect(performance.now() - start).toBeLessThan(50);
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "CIRCUIT_OPEN", attempts: 0 });
    expect(body.elapsed_ms).toBeLessThan(5);
    expect(cloud.hits).toBe(hits);
    expect((await get("/health")).body).toEqual({ status: "ok", circuit: "open" });
  });

  it("a 404 does not count toward opening the circuit", async () => {
    const cloud = await fakeCloud((_n, res) => json(res, 404, {}));
    const get = await adapter(cloud.url);
    for (let i = 0; i < 6; i++) expect((await get("/fix/kid-1")).body.status).toBe("NOT_FOUND");
    expect((await get("/health")).body.circuit).toBe("closed");
  });
});

describe("other routes", () => {
  it("GET /health reports the circuit state", async () => {
    const get = await adapter("http://127.0.0.1:1");
    expect(await get("/health")).toEqual({ status: 200, body: { status: "ok", circuit: "closed" } });
  });

  it("answers 404 for an unknown route", async () => {
    const get = await adapter("http://127.0.0.1:1");
    expect((await get("/fix")).status).toBe(404);
    expect((await get("/fix/a/b")).status).toBe(404);
  });

  it.each([".", "..", "%2E", "%2E%2E", "%E0%A4%A", "a%20b", "a%2Fb", "k".repeat(65)])(
    "answers 400 for the device id %s without calling gps-cloud",
    async (id) => {
      const cloud = await fakeCloud((_n, res) => json(res, 200, FIX));
      const { status, body } = await (await adapter(cloud.url))(`/fix/${id}`);
      expect(status).toBe(400);
      expect(body).toEqual({ error: "BAD_DEVICE_ID" });
      expect(cloud.hits).toBe(0);
    },
  );

  it("accepts letters, digits, dot, dash and underscore up to 64 characters", async () => {
    const id = `Kid_1.a-${"k".repeat(56)}`;
    const cloud = await fakeCloud((_n, res) => json(res, 200, { ...FIX, device_id: id }));
    expect((await (await adapter(cloud.url))(`/fix/${id}`)).body.status).toBe("OK");
  });
});

describe("process lifecycle", () => {
  const entry = fileURLToPath(new URL("./server.ts", import.meta.url));
  const exit = (child: ReturnType<typeof spawn>) =>
    new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));

  it.each([undefined, "", "gps-cloud:3200", "ftp://gps-cloud", "not a url"])(
    "refuses to start with GPS_CLOUD_URL=%s",
    async (cloudUrl) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PORT: "0", GPS_CLOUD_URL: cloudUrl };
    if (cloudUrl === undefined) delete env.GPS_CLOUD_URL;
    const child = spawn(process.execPath, [entry], { env, stdio: "ignore" });
    expect(await exit(child)).toEqual({ code: 2, signal: null });
    },
  );

  it("exits 0 on SIGTERM", async () => {
    const env = { ...process.env, GPS_CLOUD_URL: "http://127.0.0.1:1", PORT: "0" };
    const child = spawn(process.execPath, [entry], { env, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const exited = exit(child);
    child.kill("SIGTERM");
    expect(await exited).toEqual({ code: 0, signal: null });
  });
});
