import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAreaCheck } from "./area-check.ts";
import type { FaultEvent } from "./fault-manager.ts";
import type { Checker } from "./splitter.ts";
import { answer, hang, startStub, type Stub, type StubHandler } from "./test-stub.ts";
import { channelCount, type Channel } from "./voter.ts";

const centre = { lat: 10.7721, lon: 106.6602 };
const area = { kind: "circle" as const, center: centre, radius_m: 10 };
const inside = centre;
const outside = { lat: 10.7723698, lon: 106.6602 };

// A correct checker for circles centred on `centre`: INSIDE only at the centre.
const correct: StubHandler = (req, res) => {
  const body = req.body as { point: { lat: number } };
  answer(req.path === "/health" || body.point.lat === centre.lat ? "INSIDE" : "OUTSIDE")(req, res);
};

let stubs: Record<Checker, Stub>;
let urls: Record<Checker, string>;
let clock: number;
let events: FaultEvent[];
const now = () => clock;
const makeCheck = (opts = {}) => createAreaCheck({ urls, now, record: (e) => events.push(e), ...opts });

beforeAll(async () => {
  const [A, B, C] = await Promise.all([startStub(), startStub(), startStub()]);
  stubs = { A: A!, B: B!, C: C! };
  urls = { A: A!.url, B: B!.url, C: C!.url };
});
afterAll(() => Promise.all(Object.values(stubs).map((s) => s.close())));
beforeEach(() => {
  clock = 1_000_000;
  events = [];
  for (const s of Object.values(stubs)) {
    s.handle = correct;
    s.hits.length = 0;
  }
});
afterEach(() => vi.unstubAllEnvs());

describe("createAreaCheck", () => {
  it("returns the agreed result and the three votes", async () => {
    const check = makeCheck();
    expect(await check.check(inside, area)).toEqual({ result: "INSIDE", votes: { A: "INSIDE", B: "INSIDE", C: "INSIDE" } });
    expect(await check.check(outside, area)).toEqual({
      result: "OUTSIDE",
      votes: { A: "OUTSIDE", B: "OUTSIDE", C: "OUTSIDE" },
    });
  });

  it("AC1: a hanging checker gives TIMEOUT and the majority of the other two still decides", async () => {
    stubs.B.handle = hang;
    const decision = await makeCheck().check(inside, area);
    expect(decision).toEqual({ result: "INSIDE", votes: { A: "INSIDE", B: "TIMEOUT", C: "INSIDE" } });
    expect(events).toEqual([{ checker: "B", kind: "TIMEOUT", detail: "1 in a row" }]);
  });

  it("AC5: no majority gives UNKNOWN with a MONITORING_FAULT alert, never INSIDE", async () => {
    stubs.A.handle = hang;
    stubs.C.handle = answer("OUTSIDE");
    expect(await makeCheck().check(inside, area)).toEqual({
      result: "UNKNOWN",
      reason: "NO_MAJORITY",
      alert: "MONITORING_FAULT",
      votes: { A: "TIMEOUT", B: "INSIDE", C: "OUTSIDE" },
    });
  });

  it("AC4: three faulty cycles isolate a checker, it is not called, then a passing probe readmits it", async () => {
    const check = makeCheck({ timeoutMs: 50 });
    stubs.B.handle = hang;
    for (let i = 0; i < 3; i++) expect((await check.check(inside, area)).votes.B).toBe("TIMEOUT");
    expect(events.at(-1)).toMatchObject({ checker: "B", kind: "ISOLATED" });

    stubs.B.hits.length = 0;
    expect(await check.check(inside, area)).toEqual({ result: "INSIDE", votes: { A: "INSIDE", B: "ISOLATED", C: "INSIDE" } });
    expect(stubs.B.hits).toEqual([]);

    stubs.B.handle = correct;
    clock += 30_000;
    await check.check(inside, area);
    await check.faults.recover();
    expect(stubs.B.hits).toEqual(["GET /health", "POST /check", "POST /check"]);
    expect(events.at(-1)).toMatchObject({ checker: "B", kind: "READMITTED" });
    expect((await check.check(outside, area)).votes).toEqual({ A: "OUTSIDE", B: "OUTSIDE", C: "OUTSIDE" });
  });

  it("AC4: a probe with a wrong known answer keeps the checker isolated", async () => {
    const check = makeCheck({ timeoutMs: 50 });
    stubs.C.handle = answer("OUTSIDE");
    for (let i = 0; i < 3; i++) await check.check(inside, area);
    expect(check.faults.isolated()).toEqual(new Set(["C"]));
    clock += 30_000;
    await check.faults.recover();
    expect(events.at(-1)).toMatchObject({ checker: "C", kind: "PROBE_FAILED" });
    expect((await check.check(inside, area)).votes.C).toBe("ISOLATED");
  });

  it("D3-8: with fewer than two checkers in use every result is UNKNOWN", async () => {
    const check = makeCheck({ timeoutMs: 50 });
    stubs.A.handle = hang;
    stubs.B.handle = hang;
    for (let i = 0; i < 3; i++) await check.check(inside, area);
    expect(check.faults.isolated()).toEqual(new Set(["A", "B"]));
    expect(await check.check(inside, area)).toEqual({
      result: "UNKNOWN",
      reason: "NO_MAJORITY",
      alert: "MONITORING_FAULT",
      votes: { A: "ISOLATED", B: "ISOLATED", C: "INSIDE" },
    });
  });

  it("AC6: an injected channel-2 fault gives UNKNOWN + MONITORING_FAULT", async () => {
    const broken: Channel = () => {
      throw new Error("injected");
    };
    const decision = await makeCheck({ channels: [channelCount, broken] }).check(inside, area);
    expect(decision).toMatchObject({ result: "UNKNOWN", reason: "VOTER_ERROR", alert: "MONITORING_FAULT" });
  });

  it("reads the checker URLs from CHECKER_A_URL, CHECKER_B_URL, CHECKER_C_URL, with compose defaults", async () => {
    const seen: string[] = [];
    const fetch = (async (url: string) => {
      seen.push(url);
      throw new Error("offline");
    }) as unknown as typeof globalThis.fetch;
    vi.stubEnv("CHECKER_B_URL", "http://b.test:9");
    const decision = await createAreaCheck({ fetch }).check(inside, area);
    expect(seen).toEqual(["http://checker-a:3301/check", "http://b.test:9/check", "http://checker-c:3303/check"]);
    expect(decision.votes).toEqual({ A: "INVALID", B: "INVALID", C: "INVALID" });
  });
});
