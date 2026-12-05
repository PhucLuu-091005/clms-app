import { readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
// Node runs this file directly (type stripping), so relative imports need the .ts extension.
import { createReplay, parseExport, SPEEDS, type Row } from "./replay.ts";

export interface Device {
  id: string;
  rows: Row[];
}
type Fault = (typeof FAULTS)[number];

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const DEFAULT_DEVICES =
  "phone-child-a=data/exports/child-a-synthetic.csv,phone-child-b=data/exports/child-b-synthetic.csv";
const FAULTS = ["none", "stop", "delay", "http500", "malformed", "null", "jump", "wrongDevice"] as const;
const ACTIONS = ["play", "pause", "restart"];
const MAX_DELAY_MS = 10_000;
const MAX_CONTROL_BYTES = 4096;
const ID = /^[a-z0-9._-]{1,64}$/i;
// D7-10: a DNS-rebinding page reaches this server under its own host name, so only local and compose names pass.
const HOST = /^((127\.0\.0\.1|localhost)(:\d+)?|gps-cloud:3200)$/i;
const PAGE = readFileSync(new URL("./control.html", import.meta.url), "utf8");

// gps-cloud stands for an outside system, so it reads its own files and never the CLMS database (D1-1).
export function loadDevices(spec: string, root: string): Device[] {
  const exportsDir = realpathSync(join(root, "data/exports"));
  const seen = new Set<string>();
  return spec.split(",").map((entry) => {
    const [id = "", file = "", ...rest] = entry.split("=").map((s) => s.trim());
    if (!ID.test(id) || id === "." || id === ".." || !file || rest.length > 0) {
      throw new Error(`bad GPS_CLOUD_DEVICES entry "${entry}", expected id=data/exports/file.csv`);
    }
    if (seen.has(id.toLowerCase())) throw new Error(`duplicate device id ${id}`);
    seen.add(id.toLowerCase());
    let path: string;
    try {
      // realpath, so a symlink inside data/exports cannot point outside it.
      path = realpathSync(resolve(root, file));
    } catch {
      throw new Error(`${file} does not exist`);
    }
    if (!path.startsWith(exportsDir + sep)) throw new Error(`${file} is outside data/exports/`);
    try {
      return { id, rows: parseExport(readFileSync(path, "utf8")) };
    } catch (err) {
      throw new Error(`${file} ${(err as Error).message}`);
    }
  });
}

export function createCloud(devices: Device[], now: () => number = Date.now): http.Server {
  const byId = new Map(devices.map((d) => [d.id.toLowerCase(), d]));
  const replay = createReplay(now);
  let fault: Fault = "none";
  let delayMs = 1000;
  let stopped = new Map<Device, ReturnType<typeof fixOf>>();

  function fixOf(d: Device) {
    const { lat, lon, recordedAt } = replay.latest(d.rows);
    return { device_id: d.id, lat, lon, recorded_at: new Date(Math.round(recordedAt)).toISOString() };
  }

  const state = () => ({
    ...replay.state(),
    fault,
    delay_ms: delayMs,
    devices: Object.fromEntries(devices.map((d) => [d.id, { row: replay.latest(d.rows).index, rows: d.rows.length }])),
  });

  function control(body: Control) {
    if (body.action === "play") replay.play();
    if (body.action === "pause") replay.pause();
    if (body.action === "restart") replay.restart();
    if (body.speed !== undefined) replay.setSpeed(body.speed);
    if (body.delay_ms !== undefined) delayMs = body.delay_ms;
    if (body.fault === "stop" && fault !== "stop") stopped = new Map(devices.map((d) => [d, fixOf(d)]));
    if (body.fault !== undefined) fault = body.fault;
  }

  return http.createServer(async (req, res) => {
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const path = (req.url ?? "").split("?")[0]!;

    if (req.method === "GET" && path === "/health") return send(200, { status: "ok" });
    if (!HOST.test(req.headers.host ?? "")) return send(403, { error: "FORBIDDEN_HOST" });
    if (req.method === "GET" && path === "/control") {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
    }
    if (req.method === "GET" && path === "/control/state") return send(200, state());
    if (req.method === "POST" && path === "/control") {
      // Requiring JSON makes a cross-site form post need a CORS preflight, which this server never grants.
      if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        return send(415, { error: "UNSUPPORTED_MEDIA_TYPE" });
      }
      // A client that drops mid-body rejects the read; unhandled, that rejection would stop the process.
      const text = await readCapped(req).catch(() => null);
      if (text === null) return;
      if (text === undefined) {
        // The rest of the body is never read, so the connection cannot be reused.
        res.setHeader("connection", "close");
        return send(413, { error: "TOO_LARGE" });
      }
      const body = parseControl(text);
      if (!body) return send(400, { error: "BAD_CONTROL" });
      control(body);
      return send(200, state());
    }

    const match = req.method === "GET" ? /^\/devices\/([^/]+)\/latest$/.exec(path) : null;
    if (!match) return send(404, { error: "NOT_FOUND" });
    let device: Device | undefined;
    try {
      device = byId.get(decodeURIComponent(match[1]!).toLowerCase());
    } catch {
      device = undefined;
    }
    if (!device) return send(404, { error: "NOT_FOUND" });

    if (fault === "delay") await new Promise((r) => setTimeout(r, delayMs));
    if (fault === "http500") return send(500, { error: "INJECTED_FAULT" });
    if (fault === "malformed") return res.writeHead(200, { "content-type": "text/plain" }).end("lat=?,lon=?");
    const fix = fault === "stop" ? stopped.get(device)! : fixOf(device);
    if (fault === "null") return send(200, { ...fix, lat: null, lon: null });
    if (fault === "jump") return send(200, { ...fix, lat: fix.lat + 0.05 });
    if (fault === "wrongDevice") return send(200, { ...fix, device_id: `wrong-${device.id}` });
    send(200, fix);
  });
}

interface Control {
  action?: string;
  speed?: number;
  fault?: Fault;
  delay_ms?: number;
}

const ALLOWED: Record<string, readonly unknown[]> = { action: ACTIONS, speed: SPEEDS, fault: FAULTS };

// Validates every field before anything changes, so a bad request leaves the replay as it was.
function parseControl(text: string): Control | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  for (const [key, value] of Object.entries(body)) {
    if (key === "delay_ms") {
      if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_DELAY_MS) return undefined;
    } else if (!Object.hasOwn(ALLOWED, key) || !ALLOWED[key]!.includes(value)) {
      return undefined;
    }
  }
  return body as Control;
}

async function readCapped(req: http.IncomingMessage): Promise<string | undefined> {
  if (Number(req.headers["content-length"]) > MAX_CONTROL_BYTES) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > MAX_CONTROL_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let devices: Device[];
  try {
    devices = loadDevices(process.env.GPS_CLOUD_DEVICES ?? DEFAULT_DEVICES, REPO_ROOT);
  } catch (err) {
    console.error(`gps-cloud: ${(err as Error).message}`);
    process.exit(2);
  }
  const port = Number(process.env.PORT ?? 3200);
  const server = createCloud(devices).listen(port, () => console.log(`gps-cloud listening on ${port}`));
  // PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
  process.on("SIGTERM", () => server.close());
}
