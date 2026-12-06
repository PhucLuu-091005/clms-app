// CM-76 (D10-4): bad data and faulty checkers through the real decision path never give INSIDE.
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CheckPoint } from "../../shared/src/checker.ts";
import { createAreaCheck } from "./area-check.ts";
import { gateFix, type Fix } from "./fix-validation.ts";
import type { Checker } from "./splitter.ts";
import { answer, hang, send, startStub, type Stub, type StubHandler } from "./test-stub.ts";

const NOW = Date.parse("2026-12-06T10:00:00Z");
const DEVICE = "phone-child-a";
const R = 6_371_008.8;
const CENTRE = { lat: 10.7721, lon: 106.6602 };
const AREA = { kind: "circle" as const, center: CENTRE, radius_m: 300 };
const iso = (ms: number) => new Date(ms).toISOString();
const north = (p: CheckPoint, m: number) => ({ lat: p.lat + ((m / R) * 180) / Math.PI, lon: p.lon });

// Every bad answer that a checker could still parse says INSIDE, so a leak shows up as INSIDE.
const FAULTS: Record<string, StubHandler | "refused"> = {
  timeout: hang,
  http500: (_req, res) => send(res, 500, { error: "INTERNAL" }),
  http503: (_req, res) => send(res, 503, { error: "UNAVAILABLE" }),
  http400: (_req, res) => send(res, 400, { error: "BAD_REQUEST" }),
  malformedJson: (_req, res) => send(res, 200, '{"result":"INSIDE"'),
  wrongRequestId: ({ body }, res) => send(res, 200, { ...(body as object), request_id: "not-yours", result: "INSIDE" }),
  wrongSpecVersion: ({ body }, res) => send(res, 200, { request_id: (body as { request_id: string }).request_id, spec_version: 2, result: "INSIDE" }),
  unknownResult: ({ body }, res) => send(res, 200, { request_id: (body as { request_id: string }).request_id, spec_version: 1, result: "inside" }),
  oversizedBody: ({ body }, res) =>
    send(res, 200, { request_id: (body as { request_id: string }).request_id, spec_version: 1, result: "INSIDE", pad: "x".repeat(5000) }),
  refused: "refused",
};
const KINDS = Object.keys(FAULTS);
const LETTERS: Checker[] = ["A", "B", "C"];

type Plan = Partial<Record<Checker, string>>;
interface Case {
  category: string;
  response: { status: string; fix?: unknown } | null;
  previous?: Fix;
  // What each checker does; a checker without an entry answers INSIDE.
  plan?: Plan;
}

// mulberry32, so a failing case can be found again.
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function badFixCases(seed: number, perCategory: number): Case[] {
  const rnd = random(seed);
  const between = (lo: number, hi: number) => lo + (hi - lo) * rnd();
  const pick = <T,>(list: readonly T[]) => list[Math.floor(rnd() * list.length)]!;
  const good = (): Fix => ({ device_id: DEVICE, ...north(CENTRE, between(-200, 200)), recorded_at: iso(NOW - between(0, 59_000)) });
  const ok = (fix: unknown) => ({ status: "OK", fix });
  // Half of the values lie just past the limit, so a loosened limit lets a case through.
  const past = (limit: number, nearWidth: number, far: number) => limit + (rnd() < 0.5 ? between(0, nearWidth) : between(nearWidth, far));
  const make: Record<string, () => Omit<Case, "category">> = {
    missingFix: () => ({ response: pick([{ status: "OK" }, ok(null), ok({}), ok("fix"), ok([])]) }),
    missingField: () => {
      const fix: Record<string, unknown> = { ...good() };
      delete fix[pick(["device_id", "lat", "lon", "recorded_at"])];
      return { response: ok(fix) };
    },
    nan: () => ({ response: ok({ ...good(), [pick(["lat", "lon"])]: Number.NaN }) }),
    infinite: () => ({ response: ok({ ...good(), [pick(["lat", "lon"])]: pick([Infinity, -Infinity]) }) }),
    notANumber: () => ({ response: ok({ ...good(), [pick(["lat", "lon"])]: pick(["10.77", null, true, {}]) }) }),
    outOfRange: () => {
      const [key, limit] = pick([["lat", 90], ["lon", 180]] as const);
      return { response: ok({ ...good(), [key]: pick([1, -1]) * past(limit + 1e-9, 1e-3, limit * 9) }) };
    },
    badTime: () => ({ response: ok({ ...good(), recorded_at: pick(["yesterday", "", 1765015200000, null, "2026-13-45T99:00:00Z"]) }) }),
    stale: () => ({ response: ok({ ...good(), recorded_at: iso(NOW - past(60_001, 1_000, 86_400_000)) }) }),
    future: () => ({ response: ok({ ...good(), recorded_at: iso(NOW + past(5_001, 1_000, 86_400_000)) }) }),
    olderThanPrevious: () => {
      const fix = good();
      const previous = { ...fix, recorded_at: iso(Date.parse(fix.recorded_at) + between(1, 30_000)) };
      return { response: ok(fix), previous };
    },
    wrongDevice: () => ({ response: ok({ ...good(), device_id: pick(["phone-child-b", "", "phone-child-a ", "phone-child-a2", 42]) }) }),
    jump: () => {
      const fix = good();
      // Whole seconds: the ISO times keep milliseconds only, and a cut fraction would lower the speed below the limit.
      const seconds = Math.ceil(between(1, 50));
      const previous = { ...fix, ...north(fix, -seconds * past(55.05, 1, 2000)), recorded_at: iso(Date.parse(fix.recorded_at) - seconds * 1000) };
      return { response: ok(fix), previous };
    },
    jumpSameTime: () => {
      const fix = good();
      return { response: ok(fix), previous: { ...fix, ...north(fix, between(0.01, 100)) } };
    },
    adapterStatus: () => ({
      response: { status: pick(["TIMEOUT", "UPSTREAM_ERROR", "BAD_RESPONSE", "NOT_FOUND", "CIRCUIT_OPEN", "ok", ""]), fix: good() },
    }),
    noResponse: () => ({ response: null }),
  };
  return Object.entries(make).flatMap(([category, build]) => Array.from({ length: perCategory }, () => ({ category, ...build() })));
}

// Every combination of fault kinds that leaves no majority: two or three faulty checkers, or one faulty and a split.
function checkerFaultCases(): Case[] {
  const fix = { device_id: DEVICE, ...CENTRE, recorded_at: iso(NOW - 1000) };
  const cases: Case[] = [];
  const add = (category: string, plan: Plan) => cases.push({ category, response: { status: "OK", fix }, plan });
  for (const a of KINDS) {
    for (const b of KINDS) {
      for (const [x, y] of [["A", "B"], ["A", "C"], ["B", "C"]] as const) add("twoFaulty", { [x]: a, [y]: b });
      for (const c of KINDS) add("threeFaulty", { A: a, B: b, C: c });
    }
    for (const x of LETTERS) {
      const [y, z] = LETTERS.filter((l) => l !== x) as [Checker, Checker];
      add("oneFaultySplit", { [x]: a, [y]: "INSIDE", [z]: "OUTSIDE" });
      add("oneFaultySplit", { [x]: a, [y]: "OUTSIDE", [z]: "INSIDE" });
    }
  }
  return cases;
}

let stubs: Record<Checker, Stub>;
let refusedUrl: string;
// A case is found by its point: the splitter makes a fresh request id per call, but sends the point unchanged.
const plans = new Map<string, Plan>();
const keyOf = (p: CheckPoint) => `${p.lat},${p.lon}`;

const route =
  (checker: Checker): StubHandler =>
  (req, res) => {
    const point = (req.body as { point?: CheckPoint } | null)?.point;
    const step = (point && plans.get(keyOf(point))?.[checker]) ?? "INSIDE";
    // Reached only through the shared checker set, whose URLs are fixed: a reset connection stands in for a refused one.
    if (step === "refused") return void res.socket?.destroy();
    const fault = FAULTS[step];
    return typeof fault === "function" ? fault(req, res) : answer(step)(req, res);
  };

beforeAll(async () => {
  const [A, B, C] = await Promise.all(LETTERS.map((c) => startStub(route(c))));
  stubs = { A: A!, B: B!, C: C! };
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  refusedUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise((resolve) => closed.close(resolve));
});
afterAll(() => Promise.all(Object.values(stubs).map((s) => s.close())));

// The worker's decide(): gate the fix, then split, vote and run the fault manager (monitor.ts). Without `shared`, each
// case gets a fresh checker set, so every fault kind reaches the splitter; `shared` keeps fault counts between cases.
async function decide(c: Case, index: number, shared?: ReturnType<typeof createAreaCheck>) {
  const gate = gateFix(c.response, { deviceId: DEVICE, now: NOW, previous: c.previous });
  if (!gate.ok) return { result: gate.decision.result, votes: null };
  // A point of its own per case, about 1 cm apart: all inside the 300 m area.
  const point = c.plan ? { lat: CENTRE.lat + index * 1e-7, lon: CENTRE.lon } : { lat: gate.fix.lat, lon: gate.fix.lon };
  if (c.plan) plans.set(keyOf(point), c.plan);
  const urls = Object.fromEntries(LETTERS.map((l) => [l, c.plan?.[l] === "refused" ? refusedUrl : stubs[l].url])) as Record<Checker, string>;
  const { result, votes } = await (shared ?? createAreaCheck({ urls })).check(point, AREA);
  return { result, votes };
}

async function runAll(cases: Case[], first: number, shared?: ReturnType<typeof createAreaCheck>) {
  const decisions: Awaited<ReturnType<typeof decide>>[] = [];
  // Batches keep the run near 3 s: a timeout case waits the full 200 ms.
  for (let i = 0; i < cases.length; i += 100) {
    decisions.push(...(await Promise.all(cases.slice(i, i + 100).map((c, j) => decide(c, first + i + j, shared)))));
  }
  return decisions;
}

const leaks = (cases: Case[], decisions: { result: string }[]) =>
  cases.flatMap((c, i) => (decisions[i]!.result === "UNKNOWN" ? [] : [`${c.category} #${i}: ${decisions[i]!.result} ${JSON.stringify(c)}`]));

describe("CM-76 fail-safe suite", () => {
  it("the harness gives INSIDE for a good fix with a majority, so the suite cannot pass by accident", async () => {
    const response = { status: "OK", fix: { device_id: DEVICE, ...CENTRE, recorded_at: iso(NOW - 1000) } };
    expect((await decide({ category: "control", response }, 900_001)).result).toBe("INSIDE");
    expect((await decide({ category: "control", response, plan: { B: "timeout" } }, 900_002)).result).toBe("INSIDE");
    expect((await decide({ category: "control", response, plan: { C: "refused" } }, 900_003)).result).toBe("INSIDE");
  });

  it("gives UNKNOWN, never INSIDE, in each of at least 1000 bad-data and faulty-checker cases", async () => {
    const cases = [...badFixCases(76, 30), ...checkerFaultCases()];
    expect(cases.length).toBeGreaterThanOrEqual(1000);
    const decisions = await runAll(cases, 0);
    const results = decisions.map((d) => d.result);
    const counts = new Map<string, Record<string, number>>();
    cases.forEach((c, i) => {
      const row = counts.get(c.category) ?? {};
      row[results[i]!] = (row[results[i]!] ?? 0) + 1;
      counts.set(c.category, row);
    });
    console.log(
      [
        `fail-safe cases: ${cases.length}, UNKNOWN: ${results.filter((r) => r === "UNKNOWN").length}`,
        ...[...counts].map(([category, row]) => `  ${category.padEnd(18)} ${JSON.stringify(row)}`),
      ].join("\n"),
    );
    expect(leaks(cases, decisions)).toEqual([]);
  }, 60_000);

  it("gives UNKNOWN in every faulty-checker case on one shared checker set, where repeated faults isolate checkers", async () => {
    const cases = checkerFaultCases();
    const decisions = await runAll(cases, 100_000, createAreaCheck({ urls: { A: stubs.A.url, B: stubs.B.url, C: stubs.C.url } }));
    const isolated = decisions.filter((d) => d.votes && Object.values(d.votes).includes("ISOLATED")).length;
    console.log(`shared checker set: ${cases.length} cases, ${isolated} with an ISOLATED vote`);
    expect(isolated).toBeGreaterThan(0);
    expect(leaks(cases, decisions)).toEqual([]);
  }, 60_000);
});
