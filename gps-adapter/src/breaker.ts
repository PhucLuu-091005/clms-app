export type CircuitState = "closed" | "open" | "half_open";
// "ignore" is for an answer that proves nothing about upstream health, such as a 404 (D23-3).
export type Outcome = "success" | "failure" | "ignore";

// CM-54 §2: open after 5 failed calls in a row, try again after 30 s.
const THRESHOLD = 5;
const COOL_DOWN_MS = 30_000;

// performance.now is monotonic: a wall-clock step cannot shorten or stretch the cool-down.
export function createBreaker(now: () => number = () => performance.now()) {
  let failures = 0;
  let openedAt: number | undefined;
  let trialRunning = false;
  // Bumped on each open, so a call that started in an older period cannot change the current one.
  let generation = 0;

  const state = (): CircuitState =>
    openedAt === undefined ? "closed" : now() - openedAt >= COOL_DOWN_MS ? "half_open" : "open";

  function open() {
    openedAt = now();
    generation++;
  }

  function record(outcome: Outcome) {
    if (openedAt !== undefined) {
      // Only the half-open trial gets a token of the current open period.
      trialRunning = false;
      if (outcome === "success") {
        failures = 0;
        openedAt = undefined;
      } else if (outcome === "failure") open();
    } else if (outcome === "success") failures = 0;
    else if (outcome === "failure" && ++failures >= THRESHOLD) open();
  }

  return {
    state,
    // Returns the function that reports this call's outcome, or undefined when the call must not run.
    allow(): ((outcome: Outcome) => void) | undefined {
      const s = state();
      if (s === "open" || (s === "half_open" && trialRunning)) return undefined;
      if (s === "half_open") trialRunning = true;
      const token = generation;
      return (outcome) => {
        if (token === generation) record(outcome);
      };
    },
  };
}
