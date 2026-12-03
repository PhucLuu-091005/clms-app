import type { Votes } from "./splitter.ts";

export type Result = "INSIDE" | "OUTSIDE" | "UNKNOWN";
export type UnknownReason = "NO_MAJORITY" | "VOTER_MISMATCH" | "VOTER_ERROR" | "VOTER_LATE";
export type Decision =
  | { result: "INSIDE" | "OUTSIDE" }
  | { result: "UNKNOWN"; reason: UnknownReason; alert: "MONITORING_FAULT" };
export type Channel = (votes: Votes) => Result | Promise<Result>;

// CM-54 §2.
export const VOTER_LATE_MS = 50;
// F-5: a cycle may not wait longer for the voter.
const VOTER_BUDGET_MS = 1000;

export function channelCount(votes: Votes): Result {
  let inside = 0;
  let outside = 0;
  for (const v of Object.values(votes)) {
    if (v === "INSIDE") inside++;
    else if (v === "OUTSIDE") outside++;
  }
  if (inside >= 2) return "INSIDE";
  if (outside >= 2) return "OUTSIDE";
  return "UNKNOWN";
}

// Written differently from channelCount on purpose (FT-6): a bug in one rarely repeats in the other.
export function channelPairs({ A, B, C }: Votes): Result {
  for (const [x, y] of [[A, B], [A, C], [B, C]]) {
    if (x === y && (x === "INSIDE" || x === "OUTSIDE")) return x;
  }
  return "UNKNOWN";
}

const fault = (reason: UnknownReason): Decision => ({ result: "UNKNOWN", reason, alert: "MONITORING_FAULT" });
const isResult = (v: unknown): v is Result => v === "INSIDE" || v === "OUTSIDE" || v === "UNKNOWN";

export async function selfCheckingVote(
  votes: Votes,
  {
    channels = [channelCount, channelPairs],
    now = () => performance.now(),
  }: { channels?: readonly [Channel, Channel]; now?: () => number } = {},
): Promise<Decision> {
  const runs = channels.map((channel) =>
    new Promise<unknown>((resolve) => resolve(channel(votes))).then(
      (value) => ({ value, at: now() }),
      () => ({ value: undefined, at: now() }),
    ),
  );
  let timer: NodeJS.Timeout | undefined;
  const expiry = (ms: number) => new Promise<null>((resolve) => (timer = setTimeout(resolve, ms, null)));
  try {
    const first = await Promise.race([...runs, expiry(VOTER_BUDGET_MS)]);
    clearTimeout(timer);
    if (!first) return fault("VOTER_LATE");
    if (!isResult(first.value)) return fault("VOTER_ERROR");
    const both = await Promise.race([Promise.all(runs), expiry(VOTER_LATE_MS)]);
    if (!both) return fault("VOTER_LATE");
    const [one, two] = both as [{ value: unknown; at: number }, { value: unknown; at: number }];
    if (!isResult(one.value) || !isResult(two.value)) return fault("VOTER_ERROR");
    if (Math.abs(one.at - two.at) > VOTER_LATE_MS) return fault("VOTER_LATE");
    if (one.value !== two.value) return fault("VOTER_MISMATCH");
    return one.value === "UNKNOWN" ? fault("NO_MAJORITY") : { result: one.value };
  } finally {
    clearTimeout(timer);
  }
}
