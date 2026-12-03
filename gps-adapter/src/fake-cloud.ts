import http from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";

// A real HTTP gps-cloud for tests. `reply` runs once per request; `n` counts from 1.
export async function fakeCloud(reply: (n: number, res: http.ServerResponse) => void) {
  const fake = { url: "", hits: 0, paths: [] as string[] };
  const server = http.createServer((req, res) => {
    fake.paths.push(req.url ?? "");
    reply(++fake.hits, res);
  });
  // Bound to 127.0.0.1, not "::": on macOS another process can hold 127.0.0.1 on the same port and answer instead.
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

export const json = (res: http.ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
