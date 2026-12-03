export type CircuitState = "closed" | "open" | "half_open";
// "ignore" is for an answer that proves nothing about upstream health, such as a 404 (D23-3).
export type Outcome = "success" | "failure" | "ignore";

// CM-54 §2: open after 5 failed calls in a row, try again after 30 s.
const THRESHOLD = 5;
const COOL_DOWN_MS = 30_000;

export function createBreaker(now: () => number = Date.now) {
  let failures = 0;
  let openedAt: number | undefined;
  let trialRunning = false;

  const state = (): CircuitState =>
    openedAt === undefined ? "closed" : now() - openedAt >= COOL_DOWN_MS ? "half_open" : "open";

  return {
    state,
    allow(): boolean {
      const s = state();
      if (s === "closed") return true;
      if (s === "open" || trialRunning) return false;
      trialRunning = true;
      return true;
    },
    record(outcome: Outcome): void {
      const wasTrial = trialRunning;
      trialRunning = false;
      if (outcome === "success") {
        failures = 0;
        openedAt = undefined;
      } else if (outcome === "failure" && (wasTrial || ++failures >= THRESHOLD)) {
        openedAt = now();
      }
    },
  };
}
