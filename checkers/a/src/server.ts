import http from "node:http";
import { fileURLToPath } from "node:url";
import { check, isDegenerate, type Area, type Point } from "./geo.ts";

const MAX_BODY = 16 * 1024;

class BadRequest extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function num(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new BadRequest(`${name} must be a finite number`);
  if (v < min || v > max) throw new BadRequest(`${name} must be between ${min} and ${max}`);
  return v;
}

function point(v: unknown, name: string): Point {
  if (!isObject(v)) throw new BadRequest(`${name} must be an object`);
  return { lat: num(v.lat, `${name}.lat`, -90, 90), lon: num(v.lon, `${name}.lon`, -180, 180) };
}

function area(v: unknown): Area {
  if (!isObject(v)) throw new BadRequest("area must be an object");
  if (v.kind === "circle") {
    return { kind: "circle", center: point(v.center, "area.center"), radius_m: num(v.radius_m, "area.radius_m", 10, 5000) };
  }
  if (v.kind === "quad") {
    if (!Array.isArray(v.corners) || v.corners.length !== 4) throw new BadRequest("area.corners must hold 4 points");
    const corners = v.corners.map((c, i) => point(c, `area.corners[${i}]`));
    if (isDegenerate(corners)) throw new BadRequest("degenerate quad");
    return { kind: "quad", corners };
  }
  throw new BadRequest("area.kind must be circle or quad");
}

function decide(body: unknown) {
  if (!isObject(body)) throw new BadRequest("body must be an object");
  if (typeof body.request_id !== "string") throw new BadRequest("request_id must be a string");
  if (body.spec_version !== 1) throw new BadRequest("spec_version must be 1");
  const result = check(point(body.point, "point"), area(body.area));
  return { request_id: body.request_id, spec_version: 1, result };
}

export function createChecker(): http.Server {
  return http.createServer((req, res) => {
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json", ...(status === 413 && { connection: "close" }) }).end(JSON.stringify(body));
    const path = (req.url ?? "").split("?")[0];
    if (path !== "/check" && path !== "/health") return send(404, { error: "NOT_FOUND" });
    if (req.method !== (path === "/check" ? "POST" : "GET")) return send(405, { error: "METHOD_NOT_ALLOWED" });
    if (path === "/health") return send(200, { status: "ok" });

    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        if (!res.headersSent) {
          res.once("finish", () => req.destroy());
          send(413, { error: "PAYLOAD_TOO_LARGE" });
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          throw new BadRequest("body is not valid JSON");
        }
        send(200, decide(parsed));
      } catch (err) {
        // An unexpected bug must still answer, and never with INSIDE (SAF-1).
        if (err instanceof BadRequest) send(400, { error: "BAD_REQUEST", reason: err.message });
        else send(500, { error: "INTERNAL" });
      }
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3301);
  const server = createChecker().listen(port, () => console.log(`checker-a listening on ${port}`));
  // PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
  process.on("SIGTERM", () => server.close());
}
