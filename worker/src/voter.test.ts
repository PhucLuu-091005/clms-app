import { describe, expect, it } from "vitest";
import type { Vote, Votes } from "./splitter.ts";
import { channelCount, vote } from "./voter.ts";

const VOTES: Vote[] = ["INSIDE", "OUTSIDE", "TIMEOUT", "INVALID", "ISOLATED"];
const ALL: Votes[] = VOTES.flatMap((A) => VOTES.flatMap((B) => VOTES.map((C) => ({ A, B, C }))));
const count = (v: Votes, x: Vote) => Object.values(v).filter((y) => y === x).length;
const expected = (v: Votes) => (count(v, "INSIDE") >= 2 ? "INSIDE" : count(v, "OUTSIDE") >= 2 ? "OUTSIDE" : "UNKNOWN");

describe("channel 1 (count)", () => {
  it("AC3: over all 125 combinations, INSIDE only with at least two INSIDE votes", () => {
    expect(ALL).toHaveLength(125);
    for (const v of ALL) {
      const result = channelCount(v);
      if (count(v, "INSIDE") < 2) expect(result, JSON.stringify(v)).not.toBe("INSIDE");
      expect(result, JSON.stringify(v)).toBe(expected(v));
    }
  });
});

describe("vote", () => {
  it("returns the majority", () => {
    expect(vote({ A: "INSIDE", B: "TIMEOUT", C: "INSIDE" })).toEqual({ result: "INSIDE" });
    expect(vote({ A: "OUTSIDE", B: "OUTSIDE", C: "INSIDE" })).toEqual({ result: "OUTSIDE" });
  });

  it("AC5: no majority gives UNKNOWN with a MONITORING_FAULT alert", () => {
    const unknown = { result: "UNKNOWN", reason: "NO_MAJORITY", alert: "MONITORING_FAULT" };
    expect(vote({ A: "TIMEOUT", B: "INSIDE", C: "OUTSIDE" })).toEqual(unknown);
    expect(vote({ A: "INSIDE", B: "ISOLATED", C: "ISOLATED" })).toEqual(unknown);
    expect(vote({ A: "INVALID", B: "INVALID", C: "INSIDE" })).toEqual(unknown);
  });
});
