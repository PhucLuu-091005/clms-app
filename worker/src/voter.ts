import type { Votes } from "./splitter.ts";

export type Result = "INSIDE" | "OUTSIDE" | "UNKNOWN";
export type Decision =
  | { result: "INSIDE" | "OUTSIDE" }
  | { result: "UNKNOWN"; reason: "NO_MAJORITY"; alert: "MONITORING_FAULT" };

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

export function vote(votes: Votes): Decision {
  const result = channelCount(votes);
  return result === "UNKNOWN" ? { result, reason: "NO_MAJORITY", alert: "MONITORING_FAULT" } : { result };
}
