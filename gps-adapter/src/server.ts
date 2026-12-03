import http from "node:http";
import { fileURLToPath } from "node:url";
// Node runs this file directly (type stripping), so relative imports need the .ts extension.
import { createBreaker } from "./breaker.ts";
import { fetchFix, type FixResult } from "./client.ts";

export function createAdapter(cloudUrl: string, breaker = createBreaker()): http.Server {
  async function getFix(deviceId: string): Promise<FixResult> {
    const start = performance.now();
    const report = breaker.allow();
    if (!report) {
      return { status: "CIRCUIT_OPEN", attempts: 0, elapsed_ms: Math.round(performance.now() - start) };
    }
    const result = await fetchFix(cloudUrl, deviceId);
    report(result.status === "OK" ? "success" : result.status === "NOT_FOUND" ? "ignore" : "failure");
    return result;
  }

  return http.createServer(async (req, res) => {
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const path = (req.url ?? "").split("?")[0]!;
    if (req.method === "GET" && path === "/health") return send(200, { status: "ok", circuit: breaker.state() });
    const match = req.method === "GET" ? /^\/fix\/([^/]+)$/.exec(path) : null;
    if (!match) return send(404, { error: "NOT_FOUND" });
    const deviceId = decodeId(match[1]!);
    if (!deviceId) return send(400, { error: "BAD_DEVICE_ID" });
    send(200, await getFix(deviceId));
  });
}

// "." and ".." would become dot segments in the upstream URL and reach another gps-cloud path.
function decodeId(raw: string): string | undefined {
  try {
    const id = decodeURIComponent(raw);
    return /^[a-z0-9._-]{1,64}$/i.test(id) && id !== "." && id !== ".." ? id : undefined;
  } catch {
    return undefined;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cloudUrl = process.env.GPS_CLOUD_URL ?? "";
  if (!URL.canParse(cloudUrl) || !["http:", "https:"].includes(new URL(cloudUrl).protocol)) {
    console.error("GPS_CLOUD_URL is required and must be an http(s) URL");
    process.exit(2);
  }
  const port = Number(process.env.PORT ?? 3100);
  const server = createAdapter(cloudUrl).listen(port, () => console.log(`gps-adapter listening on ${port}`));
  // PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
  process.on("SIGTERM", () => server.close());
}
