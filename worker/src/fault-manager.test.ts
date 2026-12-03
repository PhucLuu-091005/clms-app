import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFaultManager, probeChecker, type FaultEvent } from "./fault-manager.ts";
import type { Votes } from "./splitter.ts";
import { answer, hang, send, startStub, type Stub, type StubHandler } from "./test-stub.ts";

const OK: Votes = { A: "INSIDE", B: "INSIDE", C: "INSIDE" };

function setup(probeResult: boolean | (() => Promise<boolean>) = true) {
  let clock = 1_000_000;
  const events: FaultEvent[] = [];
  const probe = vi.fn(typeof probeResult === "function" ? probeResult : async () => probeResult);
  const recorded: FaultEvent[] = [];
  const fm = createFaultManager({ probe, now: () => clock, record: (e) => (events.push(e), recorded.push(e)) });
  // One list in event order, whether observe() returned an event or record() got it.
  const observe = fm.observe;
  fm.observe = (votes) => {
    const out = observe(votes);
    events.push(...out);
    return out;
  };
  const advance = (ms: number) => (clock += ms);
  return { fm, events, recorded, probe, advance };
}

describe("fault manager", () => {
  it("AC4: three consecutive TIMEOUTs isolate the checker and record each step", () => {
    const { fm, events } = setup();
    fm.observe({ ...OK, B: "TIMEOUT" });
    fm.observe({ ...OK, B: "INVALID" });
    expect(fm.isolated()).toEqual(new Set());
    fm.observe({ ...OK, B: "TIMEOUT" });
    expect(fm.isolated()).toEqual(new Set(["B"]));
    expect(events.map((e) => [e.checker, e.kind])).toEqual([
      ["B", "TIMEOUT"],
      ["B", "INVALID"],
      ["B", "TIMEOUT"],
      ["B", "ISOLATED"],
    ]);
  });

  it("an agreeing vote resets the counter", () => {
    const { fm } = setup();
    fm.observe({ ...OK, A: "TIMEOUT" });
    fm.observe({ ...OK, A: "TIMEOUT" });
    fm.observe(OK);
    fm.observe({ ...OK, A: "TIMEOUT" });
    fm.observe({ ...OK, A: "TIMEOUT" });
    expect(fm.isolated()).toEqual(new Set());
    fm.observe({ ...OK, A: "TIMEOUT" });
    expect(fm.isolated()).toEqual(new Set(["A"]));
  });

  it("a valid vote that dissents from a majority is a fault", () => {
    const { fm, events } = setup();
    for (let i = 0; i < 3; i++) fm.observe({ A: "INSIDE", B: "OUTSIDE", C: "INSIDE" });
    expect(fm.isolated()).toEqual(new Set(["B"]));
    expect(events[0]).toMatchObject({ checker: "B", kind: "DISSENT" });
  });

  it("without a majority only TIMEOUT and INVALID count; a valid vote neither counts nor resets", () => {
    const { fm, events } = setup();
    fm.observe({ A: "INSIDE", B: "TIMEOUT", C: "OUTSIDE" });
    fm.observe({ A: "TIMEOUT", B: "TIMEOUT", C: "OUTSIDE" });
    fm.observe({ A: "INSIDE", B: "OUTSIDE", C: "INVALID" });
    expect(events.map((e) => e.checker)).toEqual(["B", "A", "B", "C"]);
    expect(fm.isolated()).toEqual(new Set());
    fm.observe({ A: "INSIDE", B: "TIMEOUT", C: "OUTSIDE" });
    expect(fm.isolated()).toEqual(new Set(["B"]));
  });

  it("ISOLATED votes count nothing, and several checkers may be isolated at once", () => {
    const { fm } = setup();
    for (let i = 0; i < 3; i++) fm.observe({ A: "TIMEOUT", B: "TIMEOUT", C: "INSIDE" });
    expect(fm.isolated()).toEqual(new Set(["A", "B"]));
    for (let i = 0; i < 5; i++) fm.observe({ A: "ISOLATED", B: "ISOLATED", C: "INSIDE" });
    expect(fm.isolated()).toEqual(new Set(["A", "B"]));
  });

  it("AC4: after the cool-down a passing probe readmits the checker with a fresh counter", async () => {
    const { fm, events, probe, advance } = setup(true);
    for (let i = 0; i < 3; i++) fm.observe({ ...OK, C: "TIMEOUT" });
    advance(29_999);
    await fm.recover();
    expect(probe).not.toHaveBeenCalled();
    advance(1);
    await fm.recover();
    expect(probe).toHaveBeenCalledWith("C");
    expect(fm.isolated()).toEqual(new Set());
    expect(events.at(-1)).toMatchObject({ checker: "C", kind: "READMITTED" });
    fm.observe({ ...OK, C: "TIMEOUT" });
    fm.observe({ ...OK, C: "TIMEOUT" });
    expect(fm.isolated()).toEqual(new Set());
  });

  it("a failing or throwing probe keeps the checker isolated for another cool-down", async () => {
    let pass = false;
    const { fm, events, probe, advance } = setup(async () => {
      if (pass) return true;
      throw new Error("down");
    });
    for (let i = 0; i < 3; i++) fm.observe({ ...OK, A: "INVALID" });
    advance(30_000);
    await fm.recover();
    expect(fm.isolated()).toEqual(new Set(["A"]));
    expect(events.at(-1)).toMatchObject({ checker: "A", kind: "PROBE_FAILED" });
    pass = true;
    advance(29_999);
    await fm.recover();
    expect(probe).toHaveBeenCalledTimes(1);
    advance(1);
    await fm.recover();
    expect(fm.isolated()).toEqual(new Set());
  });

  it("starts only one probe per checker at a time", async () => {
    let release!: (ok: boolean) => void;
    const { fm, probe, advance } = setup(() => new Promise<boolean>((r) => (release = r)));
    for (let i = 0; i < 3; i++) fm.observe({ ...OK, B: "TIMEOUT" });
    advance(30_000);
    const first = fm.recover();
    const second = fm.recover();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(fm.isolated()).toEqual(new Set(["B"]));
    release(true);
    await Promise.all([first, second]);
    expect(fm.isolated()).toEqual(new Set());
  });

  it("observe() returns its events and leaves record() to the probe events", () => {
    const { fm, recorded } = setup();
    expect(fm.observe({ ...OK, B: "TIMEOUT" })).toEqual([{ checker: "B", kind: "TIMEOUT", detail: "1 in a row" }]);
    expect(fm.observe(OK)).toEqual([]);
    expect(recorded).toEqual([]);
  });

  it("works without a record callback", () => {
    const fm = createFaultManager({ probe: async () => true });
    for (let i = 0; i < 3; i++) fm.observe({ ...OK, A: "TIMEOUT" });
    expect(fm.isolated()).toEqual(new Set(["A"]));
  });
});

describe("probeChecker", () => {
  // Answers like a correct checker for the known-answer circle: INSIDE only at its centre.
  const correct: StubHandler = (req, res) => {
    const body = req.body as { point: { lat: number }; area: { center: { lat: number } } };
    answer(req.path === "/health" || body.point.lat === body.area.center.lat ? "INSIDE" : "OUTSIDE")(req, res);
  };
  let stub: Stub;
  beforeAll(async () => (stub = await startStub()));
  afterAll(() => stub.close());

  it("passes on /health 200 and both known answers", async () => {
    stub.handle = correct;
    stub.hits.length = 0;
    expect(await probeChecker(stub.url)).toBe(true);
    expect(stub.hits).toEqual(["GET /health", "POST /check", "POST /check"]);
  });

  it("fails on a wrong known answer", async () => {
    stub.handle = answer("INSIDE");
    expect(await probeChecker(stub.url)).toBe(false);
  });

  it("fails when /health is not 200", async () => {
    stub.handle = (req, res) => (req.path === "/health" ? send(res, 503, { status: "down" }) : correct(req, res));
    expect(await probeChecker(stub.url)).toBe(false);
  });

  it("fails when /health redirects", async () => {
    stub.handle = (req, res) => {
      if (req.path === "/moved") return send(res, 200, { status: "ok" });
      if (req.path !== "/health") return correct(req, res);
      res.writeHead(307, { location: `${stub.url}/moved` });
      res.end();
    };
    expect(await probeChecker(stub.url)).toBe(false);
  });

  it("fails when the checker hangs", async () => {
    stub.handle = hang;
    expect(await probeChecker(stub.url, { timeoutMs: 50 })).toBe(false);
  });
});
