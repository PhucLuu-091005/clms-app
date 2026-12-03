import http from "node:http";
import { fileURLToPath } from "node:url";
import { checkCircle, checkQuad, isDegenerateQuad, type LatLon } from "./geo.ts";

const MAX_BODY_BYTES = 16 * 1024;

class BadRequest extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function latLon(v: unknown, name: string): LatLon {
  if (!isObject(v)) throw new BadRequest(`${name} must be an object`);
  const { lat, lon } = v;
  if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90) throw new BadRequest(`${name}.lat must be a number in [-90, 90]`);
  if (typeof lon !== "number" || !Number.isFinite(lon) || lon < -180 || lon > 180) throw new BadRequest(`${name}.lon must be a number in [-180, 180]`);
  return { lat, lon };
}

function decide(body: unknown): { request_id: string; spec_version: 1; result: "INSIDE" | "OUTSIDE" } {
  if (!isObject(body)) throw new BadRequest("body must be an object");
  const { request_id, spec_version, area } = body;
  if (typeof request_id !== "string") throw new BadRequest("request_id must be a string");
  if (spec_version !== 1) throw new BadRequest("spec_version must be 1");
  const point = latLon(body.point, "point");
  if (!isObject(area)) throw new BadRequest("area must be an object");
  if (area.kind === "circle") {
    const radius = area.radius_m;
    if (typeof radius !== "number" || !Number.isFinite(radius) || radius < 10 || radius > 5000) throw new BadRequest("area.radius_m must be a number in [10, 5000]");
    return { request_id, spec_version: 1, result: checkCircle(point, latLon(area.center, "area.center"), radius) };
  }
  if (area.kind === "quad") {
    if (!Array.isArray(area.corners) || area.corners.length !== 4) throw new BadRequest("area.corners must hold 4 points");
    const corners = area.corners.map((c, i) => latLon(c, `area.corners[${i}]`));
    if (isDegenerateQuad(corners)) throw new BadRequest("quad has a duplicate or collinear corner");
    return { request_id, spec_version: 1, result: checkQuad(point, corners) };
  }
  throw new BadRequest("area.kind must be circle or quad");
}

export function createChecker(): http.Server {
  return http.createServer((req, res) => {
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const path = (req.url ?? "").split("?")[0];
    const allowed = path === "/health" ? "GET" : path === "/check" ? "POST" : undefined;
    if (!allowed) return send(404, { error: "NOT_FOUND" });
    if (req.method !== allowed) return res.setHeader("allow", allowed), send(405, { error: "METHOD_NOT_ALLOWED" });
    if (path === "/health") return send(200, { status: "ok" });

    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejected = true;
        chunks.length = 0;
        res.setHeader("connection", "close");
        send(413, { error: "PAYLOAD_TOO_LARGE" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejected) return;
      try {
        send(200, decide(parse(Buffer.concat(chunks).toString("utf8"))));
      } catch (e) {
        if (!(e instanceof BadRequest)) return send(500, { error: "INTERNAL" });
        send(400, { error: "BAD_REQUEST", reason: e.message });
      }
    });
  });
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest("body is not valid JSON");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3303);
  const server = createChecker().listen(port, () => console.log(`checker-c listening on ${port}`));
  // PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
  process.on("SIGTERM", () => server.close());
}
