import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type StubHandler = (req: { path: string; body: unknown }, res: ServerResponse) => void;

export interface Stub {
  url: string;
  hits: string[];
  handle: StubHandler;
  close(): Promise<void>;
}

export function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
}

// Echoes the request like a correct checker, with the given result.
export const answer = (result: string): StubHandler => ({ path, body }, res) => {
  if (path === "/health") return send(res, 200, { status: "ok" });
  const { request_id, spec_version } = (body ?? {}) as Record<string, unknown>;
  send(res, 200, { request_id, spec_version, result });
};

export const hang: StubHandler = () => {};

export async function startStub(handle: StubHandler = answer("INSIDE")): Promise<Stub> {
  const stub = { hits: [] as string[], handle } as Stub;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      stub.hits.push(`${req.method} ${req.url}`);
      let body: unknown = null;
      try {
        body = JSON.parse(raw);
      } catch {
        // The handler sees null and decides.
      }
      stub.handle({ path: req.url ?? "", body }, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stub.close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
  };
  return stub;
}
