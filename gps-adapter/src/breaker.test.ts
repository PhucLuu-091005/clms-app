import { describe, expect, it } from "vitest";
import { createBreaker } from "./breaker.ts";

function setup() {
  const clock = { t: 0 };
  const breaker = createBreaker(() => clock.t);
  const fail = (n: number) => {
    for (let i = 0; i < n; i++) {
      expect(breaker.allow()).toBe(true);
      breaker.record("failure");
    }
  };
  return { clock, breaker, fail };
}

describe("circuit breaker", () => {
  it("stays closed after 4 failures and opens after the 5th", () => {
    const { breaker, fail } = setup();
    fail(4);
    expect(breaker.state()).toBe("closed");
    fail(1);
    expect(breaker.state()).toBe("open");
    expect(breaker.allow()).toBe(false);
  });

  it("an OK resets the failure count", () => {
    const { breaker, fail } = setup();
    fail(4);
    breaker.allow();
    breaker.record("success");
    fail(4);
    expect(breaker.state()).toBe("closed");
  });

  it("a 404 does not count as a failure", () => {
    const { breaker, fail } = setup();
    fail(4);
    breaker.allow();
    breaker.record("ignore");
    expect(breaker.state()).toBe("closed");
    fail(1);
    expect(breaker.state()).toBe("open");
  });

  it("refuses calls for 30 s, then lets exactly one trial through", () => {
    const { clock, breaker, fail } = setup();
    fail(5);
    clock.t = 29_999;
    expect(breaker.allow()).toBe(false);
    clock.t = 30_000;
    expect(breaker.state()).toBe("half_open");
    expect(breaker.allow()).toBe(true);
    expect(breaker.allow()).toBe(false);
  });

  it("a successful trial closes the circuit", () => {
    const { clock, breaker, fail } = setup();
    fail(5);
    clock.t = 30_000;
    breaker.allow();
    breaker.record("success");
    expect(breaker.state()).toBe("closed");
    fail(4);
    expect(breaker.state()).toBe("closed");
  });

  it("a failed trial reopens the circuit for another 30 s", () => {
    const { clock, breaker, fail } = setup();
    fail(5);
    clock.t = 30_000;
    breaker.allow();
    breaker.record("failure");
    expect(breaker.state()).toBe("open");
    clock.t = 59_999;
    expect(breaker.allow()).toBe(false);
    clock.t = 60_000;
    expect(breaker.allow()).toBe(true);
  });

  it("a 404 trial frees the slot for the next trial", () => {
    const { clock, breaker, fail } = setup();
    fail(5);
    clock.t = 30_000;
    breaker.allow();
    breaker.record("ignore");
    expect(breaker.state()).toBe("half_open");
    expect(breaker.allow()).toBe(true);
  });
});
