import { spawn } from "node:child_process";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { createCloud, DEFAULT_DEVICES, loadDevices, REPO_ROOT } from "./server.ts";

const START = Date.parse("2026-12-03T08:00:00Z");
const devices = loadDevices(DEFAULT_DEVICES, REPO_ROOT);
const rowA = devices[0]!.rows;

async function cloud() {
  let t = START;
  const server = createCloud(devices, () => t);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const get = (path: string) => fetch(base + path);
  const control = (body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
    fetch(`${base}/control`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  const latest = async (id = "phone-child-a") => (await get(`/devices/${id}/latest`)).json();
  return { port, get, control, latest, advance: (ms: number) => (t += ms) };
}

const iso = (ms: number) => new Date(ms).toISOString();

describe("GET /devices/:id/latest", () => {
  it("AC1: answers the file row for the elapsed time", async () => {
    const c = await cloud();
    const res = await c.get("/devices/phone-child-a/latest");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({ device_id: "phone-child-a", lat: rowA[0]!.lat, lon: rowA[0]!.lon, recorded_at: iso(START) });
    c.advance(10_000);
    expect(await c.latest()).toEqual({ device_id: "phone-child-a", lat: rowA[2]!.lat, lon: rowA[2]!.lon, recorded_at: iso(START + 10_000) });
  });

  it("matches the id without case and echoes the stored id", async () => {
    const c = await cloud();
    expect(await c.latest("PHONE-Child-B")).toMatchObject({ device_id: "phone-child-b", lat: devices[1]!.rows[0]!.lat });
  });

  it("answers 404 for an unknown device", async () => {
    const c = await cloud();
    const res = await c.get("/devices/nobody/latest");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "NOT_FOUND" });
    expect((await c.get("/devices/%E0%A4%A/latest")).status).toBe(404);
  });
});

describe("AC2: fault modes", () => {
  it("stop answers the fix of the moment of stop, forever", async () => {
    const c = await cloud();
    c.advance(5000);
    await c.control({ fault: "stop" });
    c.advance(30_000);
    expect(await c.latest()).toMatchObject({ lat: rowA[1]!.lat, lon: rowA[1]!.lon, recorded_at: iso(START + 5000) });
    await c.control({ fault: "none" });
    expect(await c.latest()).toMatchObject({ lon: rowA[7]!.lon, recorded_at: iso(START + 35_000) });
  });

  it("delay answers after delay_ms", async () => {
    const c = await cloud();
    expect((await c.control({ fault: "delay", delay_ms: 300 })).status).toBe(200);
    const start = performance.now();
    const res = await c.get("/devices/phone-child-a/latest");
    expect(performance.now() - start).toBeGreaterThanOrEqual(290);
    expect(await res.json()).toMatchObject({ device_id: "phone-child-a", recorded_at: iso(START) });
  });

  it("http500 answers a 500 JSON error", async () => {
    const c = await cloud();
    await c.control({ fault: "http500" });
    const res = await c.get("/devices/phone-child-a/latest");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "INJECTED_FAULT" });
  });

  it("malformed answers 200 with a non-JSON body", async () => {
    const c = await cloud();
    await c.control({ fault: "malformed" });
    const res = await c.get("/devices/phone-child-a/latest");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain");
    const text = await res.text();
    expect(() => JSON.parse(text)).toThrow();
  });

  it("null answers lat and lon null", async () => {
    const c = await cloud();
    await c.control({ fault: "null" });
    expect(await c.latest()).toEqual({ device_id: "phone-child-a", lat: null, lon: null, recorded_at: iso(START) });
  });

  it("jump moves lat by 0.05°", async () => {
    const c = await cloud();
    await c.control({ fault: "jump" });
    expect(await c.latest()).toMatchObject({ lat: rowA[0]!.lat + 0.05, lon: rowA[0]!.lon });
  });

  it("wrongDevice answers another device id", async () => {
    const c = await cloud();
    await c.control({ fault: "wrongDevice" });
    expect(await c.latest()).toMatchObject({ device_id: "wrong-phone-child-a", lat: rowA[0]!.lat });
  });
});

describe("control API", () => {
  it("GET /control serves the control page", async () => {
    const c = await cloud();
    const res = await c.get("/control");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await res.text();
    for (const text of ["Play", "Pause", "Restart", 'id="speed"', 'id="fault"', "wrongDevice"]) expect(html).toContain(text);
  });

  it("GET /control/state reports the clock, the fault and each device row", async () => {
    const c = await cloud();
    c.advance(5000);
    expect(await (await c.get("/control/state")).json()).toEqual({
      playing: true,
      speed: 1,
      fault: "none",
      delay_ms: 1000,
      devices: { "phone-child-a": { row: 1, rows: 12 }, "phone-child-b": { row: 1, rows: 12 } },
    });
  });

  it("POST /control applies play, pause, restart and speed and answers the state", async () => {
    const c = await cloud();
    c.advance(10_000);
    expect(await (await c.control({ action: "pause", speed: 10 })).json()).toMatchObject({ playing: false, speed: 10 });
    c.advance(10_000);
    expect(await c.latest()).toMatchObject({ lon: rowA[2]!.lon });
    await c.control({ action: "play" });
    c.advance(1000);
    expect(await c.latest()).toMatchObject({ lon: rowA[4]!.lon });
    await c.control({ action: "restart" });
    expect(await c.latest()).toMatchObject({ lon: rowA[0]!.lon });
  });

  it.each([
    ["an unknown fault", { fault: "boom" }],
    ["an unknown speed", { speed: 3 }],
    ["a speed as text", { speed: "2" }],
    ["an unknown action", { action: "rewind" }],
    ["an unknown key", { colour: "red" }],
    ["a __proto__ key", '{"__proto__":{"x":1}}'],
    ["delay_ms above 10000", { delay_ms: 10_001 }],
    ["a negative delay_ms", { delay_ms: -1 }],
    ["a fractional delay_ms", { delay_ms: 1.5 }],
    ["invalid JSON", "{"],
    ["an array", "[]"],
    ["null", "null"],
  ])("answers 400 for %s and changes nothing", async (_name, body) => {
    const c = await cloud();
    const res = await c.control(typeof body === "string" ? body : { speed: 2, ...body });
    expect(res.status).toBe(400);
    expect(await (await c.get("/control/state")).json()).toMatchObject({ speed: 1, fault: "none", delay_ms: 1000 });
  });

  it("answers 413 for a body above 4 KB", async () => {
    const c = await cloud();
    const res = await c.control({ fault: "none", pad: "x".repeat(4096) });
    expect(res.status).toBe(413);
  });

  it("stays up when a client drops the connection mid-body", async () => {
    const c = await cloud();
    const socket = net.connect(c.port, "127.0.0.1");
    await new Promise((resolve) => socket.once("connect", resolve));
    socket.write("POST /control HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\"fault\":");
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await c.get("/health")).status).toBe(200);
    expect(await (await c.get("/control/state")).json()).toMatchObject({ fault: "none" });
  });

  it("answers 415 when the body is not sent as JSON", async () => {
    const c = await cloud();
    const res = await c.control({ fault: "http500" }, { "content-type": "text/plain" });
    expect(res.status).toBe(415);
    expect(await (await c.get("/control/state")).json()).toMatchObject({ fault: "none" });
  });
});

// D7-10: a DNS-rebinding page reaches the server under its own host name, so only the local and compose names pass.
describe("Host allowlist", () => {
  const raw = (port: number, path: string, host: string, body?: string) =>
    new Promise<number>((resolve, reject) => {
      const headers = { host, ...(body ? { "content-type": "application/json" } : {}) };
      http
        .request({ host: "127.0.0.1", port, path, method: body ? "POST" : "GET", headers }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        })
        .on("error", reject)
        .end(body);
    });

  it("answers 403 to a foreign Host on every route except /health", async () => {
    const c = await cloud();
    for (const path of ["/control", "/control/state", "/devices/phone-child-a/latest"]) {
      expect(await raw(c.port, path, "evil.example")).toBe(403);
      expect(await raw(c.port, path, `evil.example:${c.port}`)).toBe(403);
    }
    expect(await raw(c.port, "/health", "evil.example")).toBe(200);
    expect(await raw(c.port, "/control", "evil.example", JSON.stringify({ fault: "http500" }))).toBe(403);
    expect(await (await c.get("/control/state")).json()).toMatchObject({ fault: "none" });
  });

  it("accepts the local names on any port and the compose name", async () => {
    const c = await cloud();
    for (const host of [`127.0.0.1:${c.port}`, "127.0.0.1:13200", "localhost:13200", "localhost", "gps-cloud:3200"]) {
      expect(await raw(c.port, "/control/state", host)).toBe(200);
    }
    expect(await raw(c.port, "/control/state", "gps-cloud:9999")).toBe(403);
  });
});

describe("other routes", () => {
  it("GET /health answers ok", async () => {
    const c = await cloud();
    const res = await c.get("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("answers 404 for an unknown route", async () => {
    const c = await cloud();
    expect((await c.get("/devices/phone-child-a")).status).toBe(404);
    expect((await c.get("/")).status).toBe(404);
  });
});

describe("loadDevices", () => {
  const root = mkdtempSync(join(tmpdir(), "gps-cloud-"));
  mkdirSync(join(root, "data/exports"), { recursive: true });
  writeFileSync(join(root, "data/exports/kid.csv"), "time,value\n2026-12-01T01:00:00Z,\"{\"\"lat\"\":1,\"\"lon\"\":2}\"\n");
  writeFileSync(join(root, "data/exports/bad.csv"), "time,value\n2026-12-01T01:00:00Z,oops\n");
  writeFileSync(join(root, "secret.csv"), "time,value\n2026-12-01T01:00:00Z,\"{\"\"lat\"\":1,\"\"lon\"\":2}\"\n");
  symlinkSync(join(root, "secret.csv"), join(root, "data/exports/link.csv"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reads the default seed devices", () => {
    expect(devices.map((d) => [d.id, d.rows.length])).toEqual([
      ["phone-child-a", 12],
      ["phone-child-b", 12],
    ]);
    expect(devices[0]!.rows[0]).toEqual({ t: Date.parse("2026-12-01T01:00:00Z"), lat: 10.7721, lon: 106.6578 });
  });

  it("maps each id to its file", () => {
    expect(loadDevices(" Kid-1 = data/exports/kid.csv ", root)).toEqual([{ id: "Kid-1", rows: [{ t: Date.parse("2026-12-01T01:00:00Z"), lat: 1, lon: 2 }] }]);
  });

  it.each([
    ["a file outside data/exports", "kid=secret.csv", "outside data/exports"],
    ["a path that climbs out", "kid=data/exports/../../secret.csv", "outside data/exports"],
    ["an absolute path outside", "kid=/etc/hosts", "outside data/exports"],
    ["a symlink that points outside", "kid=data/exports/link.csv", "outside data/exports"],
    ["a missing file", "kid=data/exports/none.csv", "none.csv"],
    ["a bad row", "kid=data/exports/bad.csv", "line 2"],
    ["an entry without a file", "kid", "bad GPS_CLOUD_DEVICES entry"],
    ["a bad device id", "a/b=data/exports/kid.csv", "bad GPS_CLOUD_DEVICES entry"],
    ["a duplicate id", "kid=data/exports/kid.csv,KID=data/exports/kid.csv", "duplicate device id"],
  ])("refuses %s", (_name, spec, message) => {
    expect(() => loadDevices(spec, root)).toThrow(message);
  });
});

describe("process lifecycle", () => {
  const entry = fileURLToPath(new URL("./server.ts", import.meta.url));
  const exit = (child: ReturnType<typeof spawn>) =>
    new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));

  it.each(["phone-child-a=package.json", "phone-child-a", ""])("refuses to start with GPS_CLOUD_DEVICES=%s", async (spec) => {
    const child = spawn(process.execPath, [entry], { env: { ...process.env, PORT: "0", GPS_CLOUD_DEVICES: spec }, stdio: "ignore" });
    expect(await exit(child)).toEqual({ code: 2, signal: null });
  });

  it("exits 0 on SIGTERM", async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, PORT: "0" };
    delete env.GPS_CLOUD_DEVICES;
    const child = spawn(process.execPath, [entry], { env, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const exited = exit(child);
    child.kill("SIGTERM");
    expect(await exited).toEqual({ code: 0, signal: null });
  });
});
