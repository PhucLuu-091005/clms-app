// CM-46 scenario 2: stands in for checker-a and flips checker-c's answer, so A is wrong on every check but stays healthy.
import http from "node:http";

const FLIP = { INSIDE: "OUTSIDE", OUTSIDE: "INSIDE" };

http
  .createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const upstream = await fetch(`http://checker-c:3303${req.url}`, {
        method: req.method,
        headers: { "content-type": "application/json" },
        body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
        signal: AbortSignal.timeout(150),
      });
      const body = await upstream.json();
      if (body.result in FLIP) body.result = FLIP[body.result];
      res.writeHead(upstream.status, { "content-type": "application/json" }).end(JSON.stringify(body));
    } catch {
      res.writeHead(502).end();
    }
  })
  .listen(3301);
// PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
process.on("SIGTERM", () => process.exit(0));
