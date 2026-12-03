import { describe, expect, it } from "vitest";
import type { Vote, Votes } from "./splitter.ts";
import { channelCount, channelPairs, selfCheckingVote, type Channel } from "./voter.ts";

const VOTES: Vote[] = ["INSIDE", "OUTSIDE", "TIMEOUT", "INVALID", "ISOLATED"];
const ALL: Votes[] = VOTES.flatMap((A) => VOTES.flatMap((B) => VOTES.map((C) => ({ A, B, C }))));
const count = (v: Votes, x: Vote) => Object.values(v).filter((y) => y === x).length;
const expected = (v: Votes) => (count(v, "INSIDE") >= 2 ? "INSIDE" : count(v, "OUTSIDE") >= 2 ? "OUTSIDE" : "UNKNOWN");
const fault = (reason: string) => ({ result: "UNKNOWN", reason, alert: "MONITORING_FAULT" });
const MAJORITY: Votes = { A: "INSIDE", B: "TIMEOUT", C: "INSIDE" };

describe.each([
  ["channel 1 (count)", channelCount],
  ["channel 2 (pairs)", channelPairs],
])("%s", (_name, channel) => {
  it("AC3: over all 125 combinations, INSIDE only with at least two INSIDE votes", () => {
    expect(ALL).toHaveLength(125);
    for (const v of ALL) {
      const result = channel(v);
      if (count(v, "INSIDE") < 2) expect(result, JSON.stringify(v)).not.toBe("INSIDE");
      expect(result, JSON.stringify(v)).toBe(expected(v));
    }
  });
});

describe("selfCheckingVote", () => {
  it("AC3: both channels agree on all 125 combinations and the vote is never INSIDE without a majority", async () => {
    for (const v of ALL) {
      expect(channelPairs(v), JSON.stringify(v)).toBe(channelCount(v));
      const decision = await selfCheckingVote(v);
      if (count(v, "INSIDE") < 2) expect(decision.result, JSON.stringify(v)).not.toBe("INSIDE");
      const want = expected(v);
      expect(decision, JSON.stringify(v)).toEqual(want === "UNKNOWN" ? fault("NO_MAJORITY") : { result: want });
    }
  });

  it("AC5: no majority gives UNKNOWN with a MONITORING_FAULT alert", async () => {
    expect(await selfCheckingVote({ A: "TIMEOUT", B: "INSIDE", C: "OUTSIDE" })).toEqual(fault("NO_MAJORITY"));
    expect(await selfCheckingVote({ A: "INSIDE", B: "ISOLATED", C: "ISOLATED" })).toEqual(fault("NO_MAJORITY"));
  });

  it("AC6: channel 2 throws → VOTER_ERROR", async () => {
    const broken: Channel = () => {
      throw new Error("injected");
    };
    expect(await selfCheckingVote(MAJORITY, { channels: [channelCount, broken] })).toEqual(fault("VOTER_ERROR"));
    expect(await selfCheckingVote(MAJORITY, { channels: [broken, channelPairs] })).toEqual(fault("VOTER_ERROR"));
  });

  it("AC6: a channel that answers no decision → VOTER_ERROR", async () => {
    const odd = (() => "MAYBE") as unknown as Channel;
    expect(await selfCheckingVote(MAJORITY, { channels: [channelCount, odd] })).toEqual(fault("VOTER_ERROR"));
  });

  it("AC6: channel 2 answers differently → VOTER_MISMATCH, never the channel-1 answer", async () => {
    const outside: Channel = () => "OUTSIDE";
    expect(await selfCheckingVote(MAJORITY, { channels: [channelCount, outside] })).toEqual(fault("VOTER_MISMATCH"));
    const unknown: Channel = () => "UNKNOWN";
    expect(await selfCheckingVote(MAJORITY, { channels: [channelCount, unknown] })).toEqual(fault("VOTER_MISMATCH"));
  });

  describe("lateness on an injected clock", () => {
    let clock = 0;
    const now = () => clock;
    const after = (ms: number, channel: Channel): Channel => async (v) => {
      // Microtasks only, so the comparator's real timers cannot fire first; three ticks let the
      // other channel's finish be stamped before this clock moves, whichever channel comes first.
      for (let i = 0; i < 3; i++) await Promise.resolve();
      clock += ms;
      return channel(v);
    };

    it("AC6: channel 2 finishes 60 ms after channel 1 → VOTER_LATE", async () => {
      const decision = await selfCheckingVote(MAJORITY, { channels: [channelCount, after(60, channelPairs)], now });
      expect(decision).toEqual(fault("VOTER_LATE"));
    });

    it("channel 1 finishing 60 ms after channel 2 is late too", async () => {
      const decision = await selfCheckingVote(MAJORITY, { channels: [after(60, channelCount), channelPairs], now });
      expect(decision).toEqual(fault("VOTER_LATE"));
    });

    it("AC6: 40 ms and exactly 50 ms late still give the normal decision", async () => {
      for (const ms of [40, 50]) {
        const decision = await selfCheckingVote(MAJORITY, { channels: [channelCount, after(ms, channelPairs)], now });
        expect(decision, `${ms} ms`).toEqual({ result: "INSIDE" });
      }
    });
  });

  describe("lateness on the real clock", () => {
    it("a channel 2 that never finishes → VOTER_LATE without waiting for it", async () => {
      const never: Channel = () => new Promise(() => {});
      const started = performance.now();
      expect(await selfCheckingVote(MAJORITY, { channels: [channelCount, never] })).toEqual(fault("VOTER_LATE"));
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it("two channels that never finish → VOTER_LATE after the 1000 ms budget", async () => {
      const never: Channel = () => new Promise(() => {});
      const started = performance.now();
      expect(await selfCheckingVote(MAJORITY, { channels: [never, never] })).toEqual(fault("VOTER_LATE"));
      expect(performance.now() - started).toBeGreaterThanOrEqual(990);
    });

    it("one channel throws and the other never finishes → VOTER_ERROR", async () => {
      const never: Channel = () => new Promise(() => {});
      const broken: Channel = () => {
        throw new Error("injected");
      };
      expect(await selfCheckingVote(MAJORITY, { channels: [never, broken] })).toEqual(fault("VOTER_ERROR"));
      expect(await selfCheckingVote(MAJORITY, { channels: [broken, never] })).toEqual(fault("VOTER_ERROR"));
    });

    it("a channel 2 that finishes 150 ms late → VOTER_LATE", async () => {
      const slow: Channel = (v) => new Promise((r) => setTimeout(() => r(channelPairs(v)), 150));
      expect(await selfCheckingVote(MAJORITY, { channels: [channelCount, slow] })).toEqual(fault("VOTER_LATE"));
    });
  });
});
