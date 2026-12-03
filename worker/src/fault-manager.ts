import { randomUUID } from "node:crypto";
import { ask, CHECKER_TIMEOUT_MS, CHECKERS, type Checker, type Votes } from "./splitter.ts";
import { channelCount } from "./voter.ts";

export type FaultKind = "TIMEOUT" | "INVALID" | "DISSENT" | "ISOLATED" | "READMITTED" | "PROBE_FAILED";
export interface FaultEvent { checker: Checker; kind: FaultKind; detail: string }

export interface FaultManagerOptions {
  probe: (checker: Checker) => Promise<boolean>;
  cooldownMs?: number;
  now?: () => number;
  record?: (event: FaultEvent) => unknown;
}

const FAULT_LIMIT = 3;
// Same cool-down as the GPS breaker.
export const COOLDOWN_MS = 30_000;

export function createFaultManager({ probe, cooldownMs = COOLDOWN_MS, now = Date.now, record }: FaultManagerOptions) {
  // A failing fault log must not cost a computed decision or crash the worker.
  const emit = (event: FaultEvent) => {
    try {
      Promise.resolve(record?.(event)).catch((err) => console.error("checker fault record:", err));
    } catch (err) {
      console.error("checker fault record:", err);
    }
  };
  const state = Object.fromEntries(CHECKERS.map((c) => [c, { faults: 0 }])) as Record<
    Checker,
    { faults: number; isolatedAt?: number; probe?: Promise<void> }
  >;

  return {
    isolated: () => new Set(CHECKERS.filter((c) => state[c].isolatedAt !== undefined)),

    // Returns its events instead of recording them: the caller stores them with the decision they belong to.
    observe(votes: Votes): FaultEvent[] {
      const events: FaultEvent[] = [];
      const majority = channelCount(votes);
      for (const c of CHECKERS) {
        const s = state[c];
        const v = votes[c];
        if (v === "ISOLATED" || s.isolatedAt !== undefined) continue;
        const kind = v === "TIMEOUT" || v === "INVALID" ? v : majority !== "UNKNOWN" && v !== majority ? "DISSENT" : null;
        if (!kind) {
          // Without a majority nobody knows who is wrong, so a valid vote neither counts nor resets.
          if (majority !== "UNKNOWN") s.faults = 0;
          continue;
        }
        s.faults++;
        events.push({ checker: c, kind, detail: `${s.faults} in a row` });
        if (s.faults >= FAULT_LIMIT) {
          s.isolatedAt = now();
          events.push({ checker: c, kind: "ISOLATED", detail: `after ${FAULT_LIMIT} consecutive faults` });
        }
      }
      return events;
    },

    // Runs outside the decision cycle, so a slow probe never eats the F-5 budget.
    recover(): Promise<void> {
      for (const c of CHECKERS) {
        const s = state[c];
        if (s.isolatedAt === undefined || s.probe || now() - s.isolatedAt < cooldownMs) continue;
        s.probe = new Promise<boolean>((resolve) => resolve(probe(c)))
          .catch(() => false)
          .then((ok) => {
            s.probe = undefined;
            if (ok) {
              state[c] = { faults: 0 };
              emit({ checker: c, kind: "READMITTED", detail: "recovery probe passed" });
            } else {
              s.isolatedAt = now();
              emit({ checker: c, kind: "PROBE_FAILED", detail: "recovery probe failed" });
            }
          });
      }
      return Promise.all(CHECKERS.map((c) => state[c].probe)).then(() => {});
    },
  };
}

// clear-01 and clear-02 of docs/checker-examples.json.
const KNOWN_AREA = { kind: "circle" as const, center: { lat: 10.7721, lon: 106.6602 }, radius_m: 10 };
const KNOWN = [
  { point: { lat: 10.7721, lon: 106.6602 }, expected: "INSIDE" },
  { point: { lat: 10.7723698, lon: 106.6602 }, expected: "OUTSIDE" },
];

export async function probeChecker(
  url: string,
  { timeoutMs = CHECKER_TIMEOUT_MS, fetch: fetchFn = fetch }: { timeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<boolean> {
  try {
    const health = await fetchFn(`${url}/health`, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    await health.body?.cancel();
    if (health.status !== 200) return false;
  } catch {
    return false;
  }
  for (const { point, expected } of KNOWN) {
    const request = { request_id: randomUUID(), spec_version: 1, point, area: KNOWN_AREA };
    if ((await ask(url, request, timeoutMs, fetchFn)) !== expected) return false;
  }
  return true;
}
