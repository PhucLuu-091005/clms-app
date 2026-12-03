import { describe, expect, it } from "vitest";
import { createBreaker } from "./breaker.ts";

function setup() {
  const clock = { t: 0 };
  const breaker = createBreaker(() => clock.t);
  const call = () => {
    const done = breaker.allow();
    expect(done).toBeTypeOf("function");
    return done!;
  };
  const fail = (n: number) => {
    for (let i = 0; i < n; i++) call()("failure");
  };
  return { clock, breaker, call, fail };
}

describe("circuit breaker", () => {
  it("stays closed after 4 failures and opens after the 5th", () => {
    const { breaker, fail } = setup();
    fail(4);
    expect(breaker.state()).toBe("closed");
    fail(1);
    expect(breaker.state()).toBe("open");
    expect(breaker.allow()).toBeUndefined();
  });

  it("an OK resets the failure count", () => {
    const { breaker, call, fail } = setup();
    fail(4);
    call()("success");
    fail(4);
    expect(breaker.state()).toBe("closed");
  });

  it("a 404 does not count as a failure", () => {
    const { breaker, call, fail } = setup();
    fail(4);
    call()("ignore");
    expect(breaker.state()).toBe("closed");
    fail(1);
    expect(breaker.state()).toBe("open");
  });

  it("refuses calls for 30 s, then lets exactly one trial through", () => {
    const { clock, breaker, fail } = setup();
    fail(5);
    clock.t = 29_999;
    expect(breaker.allow()).toBeUndefined();
    clock.t = 30_000;
    expect(breaker.state()).toBe("half_open");
    expect(breaker.allow()).toBeTypeOf("function");
    expect(breaker.allow()).toBeUndefined();
  });

  it("a successful trial closes the circuit", () => {
    const { clock, breaker, call, fail } = setup();
    fail(5);
    clock.t = 30_000;
    call()("success");
    expect(breaker.state()).toBe("closed");
    fail(4);
    expect(breaker.state()).toBe("closed");
  });

  it("a failed trial reopens the circuit for another 30 s", () => {
    const { clock, breaker, call, fail } = setup();
    fail(5);
    clock.t = 30_000;
    call()("failure");
    expect(breaker.state()).toBe("open");
    clock.t = 59_999;
    expect(breaker.allow()).toBeUndefined();
    clock.t = 60_000;
    expect(breaker.allow()).toBeTypeOf("function");
  });

  it("a 404 trial frees the slot for the next trial", () => {
    const { clock, breaker, call, fail } = setup();
    fail(5);
    clock.t = 30_000;
    call()("ignore");
    expect(breaker.state()).toBe("half_open");
    expect(breaker.allow()).toBeTypeOf("function");
  });

  it("ignores a late OK from a call that started before the circuit opened", () => {
    const { breaker, call, fail } = setup();
    const late = call();
    fail(5);
    late("success");
    expect(breaker.state()).toBe("open");
  });

  it("ignores a late result during the trial, so the trial slot stays taken", () => {
    const { clock, breaker, call, fail } = setup();
    const late = call();
    fail(5);
    clock.t = 30_000;
    const trial = call();
    late("failure");
    expect(breaker.state()).toBe("half_open");
    expect(breaker.allow()).toBeUndefined();
    trial("success");
    expect(breaker.state()).toBe("closed");
  });

  it("ignores a second report from the same call", () => {
    const { clock, breaker, call, fail } = setup();
    fail(5);
    clock.t = 30_000;
    const trial = call();
    trial("failure");
    trial("success");
    expect(breaker.state()).toBe("open");
  });
});
