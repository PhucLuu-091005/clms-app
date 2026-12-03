import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { split, type Checker } from "./splitter.ts";
import { answer, hang, send, startStub, type Stub } from "./test-stub.ts";

const point = { lat: 10.7721, lon: 106.6602 };
const area = { kind: "circle" as const, center: point, radius_m: 200 };
const echo = (body: unknown) => body as { request_id: string; spec_version: number };

let stubs: Record<Checker, Stub>;
let urls: Record<Checker, string>;

beforeAll(async () => {
  const [A, B, C] = await Promise.all([startStub(), startStub(), startStub()]);
  stubs = { A: A!, B: B!, C: C! };
  urls = { A: A!.url, B: B!.url, C: C!.url };
  // The first fetch in a process loads undici; keep that cost out of the timed tests.
  await split({ point, area }, { urls });
});
afterAll(() => Promise.all(Object.values(stubs).map((s) => s.close())));
beforeEach(() => {
  for (const s of Object.values(stubs)) {
    s.handle = answer("INSIDE");
    s.hits.length = 0;
  }
});

describe("split", () => {
  it("sends one request with the same request_id and spec_version 1 to all three", async () => {
    const seen: unknown[] = [];
    for (const s of Object.values(stubs)) {
      s.handle = (req, res) => {
        seen.push(req.body);
        answer("OUTSIDE")(req, res);
      };
    }
    const { requestId, votes } = await split({ point, area }, { urls });
    expect(votes).toEqual({ A: "OUTSIDE", B: "OUTSIDE", C: "OUTSIDE" });
    expect(seen).toHaveLength(3);
    for (const body of seen) expect(body).toEqual({ request_id: requestId, spec_version: 1, point, area });
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("AC1: a hanging checker gives TIMEOUT and the split returns within 220 ms", async () => {
    stubs.B.handle = hang;
    stubs.C.handle = answer("OUTSIDE");
    const started = performance.now();
    const { votes } = await split({ point, area }, { urls });
    const elapsed = performance.now() - started;
    expect(votes).toEqual({ A: "INSIDE", B: "TIMEOUT", C: "OUTSIDE" });
    expect(elapsed).toBeLessThanOrEqual(220);
  });

  it("AC1: three hanging checkers still return within 220 ms", async () => {
    for (const s of Object.values(stubs)) s.handle = hang;
    const started = performance.now();
    const { votes } = await split({ point, area }, { urls });
    expect(performance.now() - started).toBeLessThanOrEqual(220);
    expect(votes).toEqual({ A: "TIMEOUT", B: "TIMEOUT", C: "TIMEOUT" });
  });

  it("a hanging body after the headers is a TIMEOUT too", async () => {
    stubs.A.handle = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"request_id":');
    };
    const { votes } = await split({ point, area }, { urls });
    expect(votes.A).toBe("TIMEOUT");
  });

  it.each([
    ["spec_version 2", (b: unknown) => ({ ...echo(b), spec_version: 2, result: "INSIDE" })],
    ['spec_version "1"', (b: unknown) => ({ ...echo(b), spec_version: "1", result: "INSIDE" })],
    ["spec_version missing", (b: unknown) => ({ request_id: echo(b).request_id, result: "INSIDE" })],
    ["wrong request_id", (b: unknown) => ({ ...echo(b), request_id: "other", result: "INSIDE" })],
    ["request_id missing", () => ({ spec_version: 1, result: "INSIDE" })],
    ['result "MAYBE"', (b: unknown) => ({ ...echo(b), result: "MAYBE" })],
    ["result lower case", (b: unknown) => ({ ...echo(b), result: "inside" })],
    ["result missing", (b: unknown) => echo(b)],
    ["JSON null", () => null],
    ["JSON array", () => []],
  ])("AC2: INVALID on %s", async (_name, reply) => {
    stubs.A.handle = ({ body }, res) => send(res, 200, reply(body));
    const { votes } = await split({ point, area }, { urls });
    expect(votes).toEqual({ A: "INVALID", B: "INSIDE", C: "INSIDE" });
  });

  it("AC2: INVALID on HTTP 500 and on HTTP 400, even with a valid body", async () => {
    stubs.A.handle = ({ body }, res) => send(res, 500, { ...echo(body), result: "INSIDE" });
    stubs.B.handle = ({ body }, res) => send(res, 400, { ...echo(body), result: "INSIDE" });
    const { votes } = await split({ point, area }, { urls });
    expect(votes).toEqual({ A: "INVALID", B: "INVALID", C: "INSIDE" });
  });

  it("AC2: INVALID on a body that is not JSON", async () => {
    stubs.A.handle = (_req, res) => send(res, 200, "INSIDE");
    const { votes } = await split({ point, area }, { urls });
    expect(votes.A).toBe("INVALID");
  });

  it("AC2: INVALID on a body larger than 4 KB, even when it is a valid answer", async () => {
    stubs.A.handle = ({ body }, res) => send(res, 200, { ...echo(body), result: "INSIDE", pad: "x".repeat(5000) });
    const { votes } = await split({ point, area }, { urls });
    expect(votes.A).toBe("INVALID");
  });

  it("accepts a valid answer with extra properties under 4 KB", async () => {
    stubs.A.handle = ({ body }, res) => send(res, 200, { ...echo(body), result: "OUTSIDE", pad: "x".repeat(3000) });
    const { votes } = await split({ point, area }, { urls });
    expect(votes.A).toBe("OUTSIDE");
  });

  it("AC2: INVALID on a refused connection", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise((resolve) => server.close(resolve));
    const { votes } = await split({ point, area }, { urls: { ...urls, C: `http://127.0.0.1:${port}` } });
    expect(votes).toEqual({ A: "INSIDE", B: "INSIDE", C: "INVALID" });
  });

  it("INVALID on a redirect, which is not followed", async () => {
    stubs.A.handle = (_req, res) => {
      res.writeHead(307, { location: `${urls.B}/check` });
      res.end();
    };
    const { votes } = await split({ point, area }, { urls });
    expect(votes).toEqual({ A: "INVALID", B: "INSIDE", C: "INSIDE" });
    expect(stubs.B.hits).toEqual(["POST /check"]);
  });

  it("INVALID when the connection drops before an answer", async () => {
    stubs.B.handle = (_req, res) => res.socket?.destroy();
    const { votes } = await split({ point, area }, { urls });
    expect(votes.B).toBe("INVALID");
  });

  it("does not call an isolated checker and votes ISOLATED for it", async () => {
    const { votes } = await split({ point, area }, { urls, isolated: new Set<Checker>(["C"]) });
    expect(votes).toEqual({ A: "INSIDE", B: "INSIDE", C: "ISOLATED" });
    expect(stubs.C.hits).toEqual([]);
    expect(stubs.A.hits).toEqual(["POST /check"]);
  });
});
