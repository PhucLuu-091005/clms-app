// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const LB2 = "https://localhost:18444";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const html = (status: number) => new Response("<html>bad gateway</html>", { status, headers: { "content-type": "text/html" } });
const refused = () => Promise.reject(new TypeError("Failed to fetch"));
const timeout = () => Promise.reject(new DOMException("signal timed out", "TimeoutError"));

let fetchMock: ReturnType<typeof vi.fn>;
let mod: typeof import("./api");

// D7-6: the module keeps the current entry point, so each test loads a fresh copy.
beforeEach(async () => {
  vi.resetModules();
  // The own origin listed again must not count as a second entry point.
  vi.stubEnv("VITE_ENTRY_ORIGINS", `${location.origin}, ${LB2}`);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  mod = await import("./api");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const urls = () => fetchMock.mock.calls.map(([u]) => u);

describe("entry point failover (D7-6)", () => {
  it("starts with its own origin and sends credentials", async () => {
    fetchMock.mockResolvedValueOnce(json(200, []));
    await mod.api.children();
    expect(urls()).toEqual(["/api/children"]);
    expect(fetchMock.mock.calls[0]![1].credentials).toBe("include");
    expect(mod.entryOrigin()).toBe("");
  });

  it("a refused connection moves to the next entry point, retries once and stays there", async () => {
    fetchMock.mockImplementationOnce(refused).mockResolvedValueOnce(json(200, { id: "p", email: "e" })).mockResolvedValueOnce(json(200, []));
    await mod.api.login({ email: "e@x.y", password: "12345678" });
    await mod.api.children();
    expect(urls()).toEqual(["/api/auth/login", `${LB2}/api/auth/login`, `${LB2}/api/children`]);
    expect(fetchMock.mock.calls.every(([, init]) => init.credentials === "include")).toBe(true);
    expect(mod.entryOrigin()).toBe(LB2);
  });

  it("an nginx 502, 503 or 504 moves to the next entry point; the API's own 503 does not", async () => {
    for (const status of [502, 503, 504]) {
      fetchMock.mockReset().mockResolvedValueOnce(html(status)).mockResolvedValueOnce(json(200, []));
      await mod.api.children();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
    fetchMock.mockReset().mockResolvedValueOnce(json(503, { code: "DEGRADED", message: "x" }));
    await expect(mod.api.children()).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a timeout retries a GET on the next entry point but never a POST or PUT", async () => {
    fetchMock.mockImplementationOnce(timeout).mockResolvedValueOnce(json(200, []));
    await mod.api.children();
    expect(urls()).toEqual(["/api/children", `${LB2}/api/children`]);

    fetchMock.mockReset().mockImplementation(timeout);
    await expect(mod.api.ack("a1")).rejects.toThrow();
    await expect(mod.api.setMonitoring("c1", true)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // B7-R5: a refused connection cannot be told from a reset after the request was sent.
  it("a network error retries a GET, a PUT and the repeat-safe POSTs, but not POST /children or register", async () => {
    fetchMock.mockImplementation(refused);
    await expect(mod.api.addChild("An")).rejects.toThrow();
    await expect(mod.api.register({ email: "e@x.y", password: "12345678" })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of [
      () => mod.api.children(),
      () => mod.api.setMonitoring("c1", true),
      () => mod.api.login({ email: "e@x.y", password: "12345678" }),
      () => mod.api.logout(),
      () => mod.api.ack("a1"),
    ]) {
      fetchMock.mockClear();
      await expect(call()).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  });

  it("retries only once: two dead entry points give the error", async () => {
    fetchMock.mockImplementation(refused);
    await expect(mod.api.children()).rejects.toThrow("Failed to fetch");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("leaveEntry moves only away from the origin that failed", () => {
    mod.leaveEntry(LB2);
    expect(mod.entryOrigin()).toBe("");
    mod.leaveEntry("");
    expect(mod.entryOrigin()).toBe(LB2);
    mod.leaveEntry("");
    expect(mod.entryOrigin()).toBe(LB2);
    mod.leaveEntry(LB2);
    expect(mod.entryOrigin()).toBe("");
  });
});
