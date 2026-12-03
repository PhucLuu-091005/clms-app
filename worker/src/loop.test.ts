import { describe, expect, it, vi } from "vitest";
import { startLoop } from "./loop.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("startLoop", () => {
  it("D4-1: a failing tick is logged and the next tick still runs", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let n = 0;
    const loop = startLoop(async () => {
      if (++n === 1) throw new Error("db down");
    }, 10);
    await vi.waitFor(() => expect(n).toBeGreaterThanOrEqual(3));
    await loop.stop();
    expect(error).toHaveBeenCalledWith("tick failed:", expect.any(Error));
    expect(loop.lastOk()).toBeGreaterThan(0);
    error.mockRestore();
  });

  it("D4-1: an overrun tick is followed at once and never overlapped", async () => {
    let running = 0;
    let overlap = false;
    const starts: number[] = [];
    const loop = startLoop(async () => {
      overlap ||= running > 0;
      running++;
      starts.push(performance.now());
      await sleep(30);
      running--;
    }, 10);
    await vi.waitFor(() => expect(starts.length).toBeGreaterThanOrEqual(3));
    await loop.stop();
    expect(overlap).toBe(false);
    expect(starts[2]! - starts[1]!).toBeLessThan(60);
  });

  it("stop() waits for the running tick and starts no other", async () => {
    let n = 0;
    let done = false;
    const loop = startLoop(async () => {
      n++;
      await sleep(20);
      done = true;
    }, 5);
    await loop.stop();
    expect(done).toBe(true);
    await sleep(30);
    expect(n).toBe(1);
  });
});
