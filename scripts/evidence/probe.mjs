// Shared by the live evidence scripts (CM-46, CM-74, CM-77): stack access, the API session and the probe socket.
// Plain `docker compose`, like scripts/db-backup.sh: COMPOSE_PROJECT_NAME and COMPOSE_ENV_FILES pick the stack.
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import https from "node:https";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { io } from "socket.io-client";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const LAT = 10.7721;
export const LON = 106.6592;
// Contains the whole walk and gap exports, so a child on it is always INSIDE.
export const BIG_AREA = { kind: "circle", center: { lat: LAT, lon: LON }, radius_m: 2000 };
export const FAR_AREA = { kind: "circle", center: { lat: LAT + 0.05, lon: LON }, radius_m: 200 };

const exec = promisify(execFile);

// Async on purpose: a blocking call would stop the probe socket from acknowledging alerts and skew delivery times.
export async function compose(...args) {
  const { stdout } = await exec("docker", ["compose", ...args], { cwd: ROOT, maxBuffer: 64 << 20 });
  return stdout.trim();
}
export const docker = async (...args) => (await exec("docker", args, { maxBuffer: 16 << 20 })).stdout.trim();

// Through the HAProxy `db`, so a query reaches the current Patroni leader.
export const sql = (query) => compose("exec", "-T", "db", "psql", "-h", "127.0.0.1", "-U", "clms", "-d", "clms", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-c", query);
export const rows = async (query) => JSON.parse((await sql(`SELECT coalesce(json_agg(t), '[]') FROM (${query}) t`)) || "[]");
export const dbNow = async () => Date.parse(await sql("SELECT to_json(now())#>>'{}'"));

export async function retry(fn, timeoutMs, pauseMs = 1000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (Date.now() > end) throw err;
      await sleep(pauseMs);
    }
  }
}

export async function waitFor(fn, timeoutMs, pauseMs = 500) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) return undefined;
    await sleep(pauseMs);
  }
}

const hostPort = async (service, port) => (await compose("port", service, String(port))).split(":").pop();

export async function gpsControl(body) {
  const res = await fetch(`http://127.0.0.1:${await hostPort("gps-cloud", 3200)}/control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`gps-cloud control answered ${res.status}`);
  return res.json();
}

// The entry point's self-signed certificate is pinned instead of turning TLS checks off.
export async function session({ email = process.env.EVIDENCE_EMAIL ?? "parent.a@clms.test", password = process.env.EVIDENCE_PASSWORD ?? "Clms-demo-2026" } = {}) {
  const port = await hostPort("lb-1", 443);
  const ca = await compose("exec", "-T", "lb-1", "cat", "/etc/nginx/certs/clms.crt");
  const base = `https://localhost:${port}`;
  let cookie = "";
  let last = 0;

  function request(method, path, body) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const start = performance.now();
      const req = https.request(
        `${base}/api${path}`,
        { method, ca, timeout: 10_000, headers: { cookie, ...(data && { "content-type": "application/json" }) } },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => {
            let json;
            try {
              json = JSON.parse(text);
            } catch {
              json = text;
            }
            resolve({ status: res.statusCode, body: json, headers: res.headers, ms: Math.round(performance.now() - start) });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end(data);
    });
  }

  // Paced under the API limit of 60 requests per minute per account.
  async function api(method, path, body) {
    await sleep(Math.max(0, last + 1050 - Date.now()));
    last = Date.now();
    return request(method, path, body).catch((err) => ({ status: 0, body: err.message, ms: Math.round(Date.now() - last) }));
  }

  const login = await api("POST", "/auth/login", { email, password });
  const set = [login.headers?.["set-cookie"] ?? []].flat().find((c) => c.startsWith("clms_session="));
  if (login.status !== 200 || !set) throw new Error(`login failed: ${login.status} ${JSON.stringify(login.body)}`);
  cookie = set.split(";")[0];

  async function must(method, path, body) {
    const res = await api(method, path, body);
    if (res.status < 200 || res.status > 299) throw new Error(`${method} ${path} answered ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  }

  let children;
  // Finds the child by name or adds it, then links the device and saves the area; monitoring stays as it is.
  async function ensureChild(name, device, area) {
    children ??= await must("GET", "/children");
    let child = children.find((c) => c.name === name);
    if (!child) children.push((child = await must("POST", "/children", { name })));
    if (child.device_external_id !== device) await must("PUT", `/children/${child.id}/device`, { external_id: device });
    await must("PUT", `/children/${child.id}/area`, area);
    return child.id;
  }

  // The page stand-in: acknowledges each alert:new like an open tab, which is what marks an alert DELIVERED.
  function probe() {
    const events = [];
    const socket = io(base, { transports: ["websocket"], ca, extraHeaders: { cookie }, forceNew: true, reconnectionDelay: 250, reconnectionDelayMax: 1000 });
    const log = (name, data) => events.push({ t: Date.now(), name, data });
    socket.on("connect", () => log("connect"));
    socket.on("disconnect", (reason) => log("disconnect", reason));
    socket.on("alert:new", (alert, ack) => {
      log("alert:new", alert);
      if (typeof ack === "function") ack();
    });
    socket.on("alert:updated", (alert) => log("alert:updated", alert));
    return {
      socket,
      events,
      connected: () => socket.connected,
      close: () => socket.close(),
    };
  }

  return { base, api, must, ensureChild, probe };
}

export function report(outDir, file, lines) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, file), lines.join("\n") + "\n");
}

export function args(argv, defaults) {
  const out = { ...defaults, _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) out[a.slice(2)] = argv[++i];
    else out._.push(a);
  }
  return out;
}
