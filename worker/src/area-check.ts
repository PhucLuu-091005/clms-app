import type { CheckArea, CheckPoint } from "../../shared/src/checker.ts";
import { COOLDOWN_MS, createFaultManager, probeChecker, type FaultEvent } from "./fault-manager.ts";
import { CHECKER_TIMEOUT_MS, split, type Checker, type Votes } from "./splitter.ts";
import { selfCheckingVote, type Channel, type Decision } from "./voter.ts";

export type AreaDecision = Decision & { votes: Votes; events: FaultEvent[] };

export interface AreaCheckOptions {
  urls?: Record<Checker, string>;
  timeoutMs?: number;
  cooldownMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
  record?: (event: FaultEvent) => unknown;
  channels?: readonly [Channel, Channel];
}

export function createAreaCheck({
  urls = {
    A: process.env.CHECKER_A_URL ?? "http://checker-a:3301",
    B: process.env.CHECKER_B_URL ?? "http://checker-b:3302",
    C: process.env.CHECKER_C_URL ?? "http://checker-c:3303",
  },
  timeoutMs = CHECKER_TIMEOUT_MS,
  cooldownMs = COOLDOWN_MS,
  fetch: fetchFn = fetch,
  now,
  record,
  channels,
}: AreaCheckOptions = {}) {
  // observe() emits synchronously, so events seen while `sink` is set belong to that one check.
  let sink: FaultEvent[] | undefined;
  const faults = createFaultManager({
    probe: (c) => probeChecker(urls[c], { timeoutMs, fetch: fetchFn }),
    cooldownMs,
    now,
    record: (event) => (sink ? sink.push(event) : record?.(event)),
  });
  return {
    faults,
    async check(point: CheckPoint, area: CheckArea): Promise<AreaDecision> {
      void faults.recover();
      const { votes } = await split({ point, area }, { urls, timeoutMs, fetch: fetchFn, isolated: faults.isolated() });
      const events: FaultEvent[] = [];
      sink = events;
      try {
        faults.observe(votes);
      } finally {
        sink = undefined;
      }
      return { ...(await selfCheckingVote(votes, { channels })), votes, events };
    },
  };
}
