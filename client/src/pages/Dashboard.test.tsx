// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Set before api.ts loads: it reads the entry points once.
const io = vi.hoisted(() => {
  vi.stubEnv("VITE_ENTRY_ORIGINS", "https://localhost:18444");
  return { calls: [] as unknown[][], handlers: {} as Record<string, (...a: unknown[]) => void> };
});
vi.mock("socket.io-client", () => ({
  io: (...args: unknown[]) => {
    io.calls.push(args);
    const socket = {
      on: (event: string, fn: (...a: unknown[]) => void) => ((io.handlers[event] = fn), socket),
      close: () => {},
      disconnect: () => {},
    };
    return socket;
  },
}));
vi.mock("../auth", () => ({ useAuth: () => ({ parent: { id: "p", email: "p@x.y" }, logout: async () => {} }) }));

const { Dashboard } = await import("./Dashboard");

afterEach(cleanup);
afterAll(() => vi.unstubAllEnvs());

describe("socket entry point failover (D7-6, B7-R6)", () => {
  it("opens the next socket on the other entry point after connect_error", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      new Response(url.endsWith("/auth/me") ? '{"id":"p","email":"p@x.y"}' : "[]", { headers: { "content-type": "application/json" } }),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<Dashboard />);
      await waitFor(() => expect(io.calls).toHaveLength(1));
      expect(io.calls[0]![0]).toBeUndefined();
      act(() => io.handlers.connect_error!(new Error("websocket error")));
      act(() => void vi.advanceTimersByTime(3000));
      expect(io.calls).toHaveLength(2);
      expect(io.calls[1]![0]).toBe("https://localhost:18444");
      act(() => io.handlers.connect_error!(new Error("websocket error")));
      act(() => void vi.advanceTimersByTime(3000));
      expect(io.calls[2]![0]).toBeUndefined();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
