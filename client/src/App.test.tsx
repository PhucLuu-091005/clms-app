// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Alert, Area, ChildStatus } from "@clms/shared";
import { App } from "./App";
import type { AreaMap } from "./components/AreaMap";

type MapProps = Parameters<typeof AreaMap>[0];

const socket = vi.hoisted(() => ({
  handlers: {} as Record<string, (...args: unknown[]) => void>,
  on(event: string, fn: (...args: unknown[]) => void) {
    this.handlers[event] = fn;
    return this;
  },
  disconnect: (() => {}) as () => void,
  close: (() => {}) as () => void,
}));
const io = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("socket.io-client", () => ({
  io: (...args: unknown[]) => {
    io.calls.push(args);
    return socket;
  },
}));

// Leaflet needs SVG and canvas, which jsdom lacks; the stub records the props and lets a test click the map.
const map = vi.hoisted(() => ({ props: null as null | MapProps }));
vi.mock("./components/AreaMap", () => ({
  AreaMap: (p: MapProps) => {
    map.props = p;
    return <div data-testid="map" />;
  },
}));

const PARENT = { id: "p1", email: "parent.a@clms.test" };
const GOOD = "Correct-pass-1";

function json(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

const OFF_STATUS: ChildStatus = {
  monitoring_enabled: false,
  decision: null,
  decided_at: null,
  fix: null,
  fix_recorded_at: null,
  fix_age_s: null,
  stale: true,
  reason: "MONITORING_OFF",
};

let session: boolean;
let children: Array<{ id: string; name: string; device_external_id: string | null }>;
let fetchMock: ReturnType<typeof vi.fn>;
let areas: Record<string, Area | null>;
let monitoring: Record<string, boolean>;
let statuses: Record<string, ChildStatus>;
let alertList: Alert[];
// A test sets this to answer one URL its own way; it returns undefined for the rest.
let override: ((url: string, init?: RequestInit) => Response | Promise<Response> | undefined) | undefined;

beforeEach(() => {
  socket.handlers = {};
  socket.disconnect = vi.fn();
  socket.close = vi.fn();
  io.calls = [];
  session = false;
  children = [];
  areas = {};
  monitoring = {};
  statuses = {};
  alertList = [];
  override = undefined;
  map.props = null;
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const own = override?.(url, init);
    if (own) return own;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url === "/api/auth/me") return session ? json(200, PARENT) : json(401, { code: "UNAUTHORIZED", message: "x" });
    if (url === "/api/auth/login") {
      if (body.password !== GOOD) return json(401, { code: "UNAUTHORIZED", message: "x" });
      session = true;
      return json(200, PARENT);
    }
    if (url === "/api/auth/register") {
      if (body.email === PARENT.email) return json(409, { code: "CONFLICT", message: "x" });
      session = true;
      return json(201, { id: "p2", email: body.email });
    }
    if (url === "/api/auth/logout") {
      session = false;
      return json(204);
    }
    if (url === "/api/children") {
      if (init?.method !== "POST") return json(200, children);
      const child = { id: `c${children.length + 1}`, name: body.name, device_external_id: null };
      children.push(child);
      return json(201, child);
    }
    const device = /^\/api\/children\/(\w+)\/device$/.exec(url);
    if (device && init?.method === "PUT") {
      if (body.external_id === "taken") return json(409, { code: "CONFLICT", message: "x" });
      if (body.external_id === "bad id") return json(400, { code: "VALIDATION", message: "x" });
      const child = children.find((c) => c.id === device[1])!;
      child.device_external_id = body.external_id;
      return json(200, child);
    }
    const sub = /^\/api\/children\/(\w+)\/(area|monitoring|status|alerts)$/.exec(url);
    if (sub) {
      const [, id, what] = sub as unknown as [string, string, string];
      if (what === "area" && init?.method === "PUT") {
        areas[id] = body;
        return json(200, { config_version: 1, area: body });
      }
      if (what === "area") return json(200, { config_version: areas[id] ? 1 : 0, area: areas[id] ?? null });
      if (what === "monitoring" && init?.method === "PUT") monitoring[id] = body.enabled;
      if (what === "monitoring") return json(200, { enabled: monitoring[id] ?? statuses[id]?.monitoring_enabled ?? false });
      if (what === "status") return json(200, statuses[id] ?? OFF_STATUS);
      return json(200, alertList.filter((a) => a.child_id === id));
    }
    const ack = /^\/api\/alerts\/(\w+)\/ack$/.exec(url);
    if (ack && init?.method === "POST") {
      const a = alertList.find((x) => x.id === ack[1]);
      if (!a) return json(404, { code: "NOT_FOUND", message: "x" });
      if (a.status === "CANCELLED") return json(409, { code: "CONFLICT", message: "x" });
      Object.assign(a, { status: "ACKED", acked_at: "2026-12-03T08:00:09.000Z", delivered_at: a.delivered_at ?? "2026-12-03T08:00:09.000Z" });
      return json(200, a);
    }
    return json(500, { code: "INTERNAL", message: "x" });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Probe() {
  const l = useLocation();
  return <output data-testid="loc">{l.pathname + l.search}</output>;
}

const meCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/api/auth/me"));

const open = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Probe />
    </MemoryRouter>,
  );

const calls = (url: string) => fetchMock.mock.calls.filter(([u]) => u === url).length;

async function logIn(password = GOOD) {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Email"), PARENT.email);
  await user.type(screen.getByLabelText("Mật khẩu"), password);
  await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
  return user;
}

describe("route guard", () => {
  it("sends a logged-out visitor from /dashboard to the login page and never shows the dashboard", async () => {
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(document.body.textContent ?? ""));
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    open("/dashboard");
    expect(screen.getByText("Đang tải…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Đăng xuất" })).toBeNull();
    expect(await screen.findByRole("heading", { name: "Đăng nhập" })).toBeTruthy();
    observer.disconnect();
    expect(seen.some((t) => t.includes("Đăng xuất"))).toBe(false);
  });

  it("shows the dashboard to a logged-in parent", async () => {
    session = true;
    open("/dashboard");
    expect(await screen.findByText(PARENT.email)).toBeTruthy();
    expect(calls("/api/auth/me")).toBe(1);
  });
});

describe("login", () => {
  it("goes to the dashboard after a good login", async () => {
    open("/login");
    await logIn();
    expect(await screen.findByText(PARENT.email)).toBeTruthy();
  });

  it("goes to the dashboard after a good login when the first me() failed with 503", async () => {
    fetchMock.mockImplementationOnce(async () => json(503, { code: "DEGRADED", message: "x" }));
    open("/login");
    await logIn();
    expect(await screen.findByText(PARENT.email)).toBeTruthy();
  });

  it("returns to the wanted path, query included, after login", async () => {
    open("/dashboard?tab=1");
    expect(await screen.findByRole("heading", { name: "Đăng nhập" })).toBeTruthy();
    expect(screen.getByTestId("loc").textContent).toBe("/login");
    await logIn();
    expect(await screen.findByText(PARENT.email)).toBeTruthy();
    expect(screen.getByTestId("loc").textContent).toBe("/dashboard?tab=1");
  });

  it("shows a message and clears the password on a wrong password", async () => {
    open("/login");
    await logIn("Wrong-pass-12");
    expect((await screen.findByRole("alert")).textContent).toBe("Email hoặc mật khẩu không đúng");
    expect((screen.getByLabelText("Mật khẩu") as HTMLInputElement).value).toBe("");
  });

  it("shows the outage message when the network fails", async () => {
    open("/login");
    fetchMock.mockRejectedValueOnce(new TypeError("down"));
    await logIn();
    expect((await screen.findByRole("alert")).textContent).toBe("Hệ thống tạm gián đoạn, thử lại sau");
  });

  it("sends no request when the fields are invalid", async () => {
    open("/login");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Email"), "not-an-email");
    await user.type(screen.getByLabelText("Mật khẩu"), "short");
    await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
    const email = screen.getByLabelText("Email");
    expect(email.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("Mật khẩu").getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(email);
    expect(calls("/api/auth/login")).toBe(0);
  });
});

describe("logout", () => {
  it("returns to the login page", async () => {
    session = true;
    open("/dashboard");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Đăng xuất" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Đăng nhập" })).toBeTruthy());
    expect(calls("/api/auth/logout")).toBe(1);
  });
});

describe("register", () => {
  async function fill(email: string) {
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Email"), email);
    await user.type(screen.getByLabelText("Mật khẩu"), GOOD);
    await user.click(screen.getByRole("button", { name: "Đăng ký" }));
  }

  it("goes to the dashboard after a new registration", async () => {
    open("/register");
    await fill("new@clms.test");
    expect(await screen.findByText("new@clms.test")).toBeTruthy();
  });

  it("shows a message when the email is taken", async () => {
    open("/register");
    await fill(PARENT.email);
    expect((await screen.findByRole("alert")).textContent).toBe("Email này đã được dùng");
  });
});

describe("review round 1", () => {
  it.each([
    ["an email without a dot in the domain", "parent@clms", GOOD],
    ["a password over 72 UTF-8 bytes", PARENT.email, "ệ".repeat(25)],
  ])("sends no request for %s", async (_name, email, password) => {
    open("/login");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Email"), email);
    await user.type(screen.getByLabelText("Mật khẩu"), password);
    await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
    expect(document.querySelectorAll('[aria-invalid="true"]').length).toBe(1);
    expect(calls("/api/auth/login")).toBe(0);
  });

  it("maps a 400 to a Vietnamese field error and hides the server text", async () => {
    open("/login");
    fetchMock.mockImplementationOnce(async () =>
      json(400, { code: "VALIDATION", message: "email must be a valid email address" }),
    );
    await logIn();
    const email = await screen.findByLabelText("Email");
    await waitFor(() => expect(email.getAttribute("aria-invalid")).toBe("true"));
    expect(document.body.textContent).not.toContain("must be");
    expect(email.getAttribute("aria-describedby")).toBeTruthy();
  });

  it("shows the outage message and a retry button when me() fails with 503", async () => {
    fetchMock.mockImplementationOnce(async () => json(503, { code: "DEGRADED", message: "x" }));
    session = true;
    open("/dashboard");
    expect((await screen.findByRole("alert")).textContent).toContain("Hệ thống tạm gián đoạn, thử lại sau");
    expect(screen.queryByRole("button", { name: "Đăng xuất" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Thử lại" }));
    expect(await screen.findByText(PARENT.email)).toBeTruthy();
  });

  // SAF-2: a parent who reloads during a DB failover must get the dashboard and its alerts back without a click.
  it("asks me() again every 3 s while the outage message shows, and shows the dashboard when it answers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fetchMock.mockImplementationOnce(async () => json(503, { code: "DEGRADED", message: "x" }));
      fetchMock.mockImplementationOnce(
        () => new Promise((r) => setTimeout(() => r(json(503, { code: "DEGRADED", message: "x" })), 50)),
      );
      session = true;
      open("/dashboard");
      const outage = await screen.findByRole("alert");
      expect(outage.textContent).toContain("Hệ thống tạm gián đoạn, thử lại sau");
      // The same node while the retry waits and after it fails: a remounted live region makes a screen reader
      // announce the outage again on every retry.
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(outage.isConnected).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(50));
      expect(outage.isConnected).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(await screen.findByText(PARENT.email)).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(9000));
      expect(meCalls()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  // A late 503 from a second parallel me() would put the outage screen over the dashboard and drop its socket.
  it("sends one me() at a time when 'Thử lại' is clicked just before the timer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fetchMock.mockImplementationOnce(async () => json(503, { code: "DEGRADED", message: "x" }));
      fetchMock.mockImplementationOnce(
        () => new Promise((r) => setTimeout(() => r(json(200, PARENT)), 500)),
      );
      fetchMock.mockImplementationOnce(
        () => new Promise((r) => setTimeout(() => r(json(503, { code: "DEGRADED", message: "x" })), 1000)),
      );
      session = true;
      open("/dashboard");
      await screen.findByRole("alert");
      await act(() => vi.advanceTimersByTimeAsync(2900));
      fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(screen.getByText(PARENT.email)).toBeTruthy();
      expect(screen.queryByText("Hệ thống tạm gián đoạn, thử lại sau")).toBeNull();
      expect(meCalls()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops asking me() when it answers 401 and shows the login page", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fetchMock.mockImplementationOnce(async () => json(503, { code: "DEGRADED", message: "x" }));
      fetchMock.mockImplementationOnce(async () => json(401, {}));
      open("/dashboard");
      await screen.findByRole("alert");
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(await screen.findByRole("heading", { name: "Đăng nhập" })).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(9000));
      expect(meCalls()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the new session when a slow initial me() answers 401 after login", async () => {
    let release!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise((r) => (release = () => r(json(401, {})))));
    open("/login");
    await logIn();
    expect(await screen.findByText(PARENT.email)).toBeTruthy();
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText(PARENT.email)).toBeTruthy();
  });

  it("goes to the login page when a later call answers 401", async () => {
    session = true;
    open("/dashboard");
    const user = userEvent.setup();
    const button = await screen.findByRole("button", { name: "Đăng xuất" });
    fetchMock.mockImplementationOnce(async () => json(401, { code: "UNAUTHORIZED", message: "x" }));
    await user.click(button);
    expect(await screen.findByRole("heading", { name: "Đăng nhập" })).toBeTruthy();
  });

  it("stays on the dashboard and shows an alert when logout fails with 503", async () => {
    session = true;
    open("/dashboard");
    const user = userEvent.setup();
    const button = await screen.findByRole("button", { name: "Đăng xuất" });
    // Only the logout fails: a once-mock can be taken by a dashboard load that starts after the button shows.
    override = (url) => (url === "/api/auth/logout" ? json(503, { code: "DEGRADED", message: "x" }) : undefined);
    await user.click(button);
    // D4-10: under a loaded test run the default 1 s was too short.
    expect((await screen.findByRole("alert", {}, { timeout: 5000 })).textContent).toBe("Hệ thống tạm gián đoạn, thử lại sau");
    expect(screen.getByText(PARENT.email)).toBeTruthy();
  });

  it("focuses the password after a wrong password and the email after a 409", async () => {
    open("/login");
    await logIn("Wrong-pass-12");
    await screen.findByRole("alert");
    expect(document.activeElement).toBe(screen.getByLabelText("Mật khẩu"));
    cleanup();
    open("/register");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Email"), PARENT.email);
    await user.type(screen.getByLabelText("Mật khẩu"), GOOD);
    await user.click(screen.getByRole("button", { name: "Đăng ký" }));
    await screen.findByRole("alert");
    expect(document.activeElement).toBe(screen.getByLabelText("Email"));
  });
});

describe("children and devices", () => {
  const openDashboard = () => {
    session = true;
    open("/dashboard");
    return userEvent.setup();
  };

  it("lists the children with their device or a hint", async () => {
    children = [
      { id: "c1", name: "Child A", device_external_id: "phone-child-a" },
      { id: "c2", name: "Bé Bình", device_external_id: null },
    ];
    openDashboard();
    const items = await screen.findAllByRole("listitem");
    expect(items[0]!.textContent).toContain("Child A");
    expect(items[0]!.textContent).toContain("phone-child-a");
    expect(items[1]!.textContent).toContain("Bé Bình");
    expect(items[1]!.textContent).toContain("Chưa gắn thiết bị");
  });

  it("adds a child and shows it without a reload", async () => {
    const user = openDashboard();
    await user.type(await screen.findByLabelText("Tên của bé"), "Bé An");
    await user.click(screen.getByRole("button", { name: "Thêm con" }));
    expect((await screen.findByRole("listitem")).textContent).toContain("Bé An");
    expect((screen.getByLabelText("Tên của bé") as HTMLInputElement).value).toBe("");
    expect(JSON.parse(String(fetchMock.mock.calls.find(([, i]) => i?.method === "POST" && i.body)?.[1].body))).toEqual({
      name: "Bé An",
    });
  });

  it("links a device to a child", async () => {
    children = [{ id: "c1", name: "Bé An", device_external_id: null }];
    const user = openDashboard();
    await user.type(await screen.findByLabelText("Mã thiết bị của Bé An"), "dev-1");
    await user.click(screen.getByRole("button", { name: "Gắn thiết bị cho Bé An" }));
    await waitFor(() => expect(screen.getByRole("listitem").textContent).toContain("dev-1"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a Vietnamese message on a 409", async () => {
    children = [{ id: "c1", name: "Bé An", device_external_id: null }];
    const user = openDashboard();
    await user.type(await screen.findByLabelText("Mã thiết bị của Bé An"), "taken");
    await user.click(screen.getByRole("button", { name: "Gắn thiết bị cho Bé An" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Thiết bị này đã được gắn cho bé khác");
    expect(screen.getByRole("listitem").textContent).toContain("Chưa gắn thiết bị");
  });

  it("shows a Vietnamese message on a 400 and hides the server text", async () => {
    children = [{ id: "c1", name: "Bé An", device_external_id: null }];
    const user = openDashboard();
    await user.type(await screen.findByLabelText("Mã thiết bị của Bé An"), "bad id");
    await user.click(screen.getByRole("button", { name: "Gắn thiết bị cho Bé An" }));
    expect((await screen.findByRole("alert")).textContent).toContain("1 đến 64 ký tự");
  });

  it("shows the outage message when linking or adding fails", async () => {
    children = [{ id: "c1", name: "Bé An", device_external_id: null }];
    const user = openDashboard();
    await user.type(await screen.findByLabelText("Mã thiết bị của Bé An"), "dev-1");
    fetchMock.mockRejectedValueOnce(new TypeError("down"));
    await user.click(screen.getByRole("button", { name: "Gắn thiết bị cho Bé An" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Hệ thống tạm gián đoạn, thử lại sau");
    await user.type(screen.getByLabelText("Tên của bé"), "Bé Bình");
    fetchMock.mockImplementationOnce(async () => json(503, { code: "DEGRADED", message: "x" }));
    await user.click(screen.getByRole("button", { name: "Thêm con" }));
    await waitFor(() =>
      expect(document.getElementById("child-name-error")?.textContent).toBe("Hệ thống tạm gián đoạn, thử lại sau"),
    );
    expect(screen.getByLabelText("Tên của bé").getAttribute("aria-describedby")).toBe("child-name-error");
  });

  it("reloads the list after an add when the first load failed", async () => {
    children = [{ id: "c1", name: "Child A", device_external_id: null }];
    session = true;
    fetchMock.mockImplementationOnce(async () => json(200, PARENT));
    fetchMock.mockImplementationOnce(async () => json(503, { code: "DEGRADED", message: "x" }));
    open("/dashboard");
    await screen.findByRole("alert");
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Tên của bé"), "Bé An");
    await user.click(screen.getByRole("button", { name: "Thêm con" }));
    await waitFor(() => expect(screen.getAllByRole("listitem").length).toBe(2));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the outage message when the list cannot load", async () => {
    session = true;
    fetchMock.mockImplementationOnce(async () => json(200, PARENT));
    fetchMock.mockImplementationOnce(async () => json(503, { code: "DEGRADED", message: "x" }));
    open("/dashboard");
    expect((await screen.findByRole("alert")).textContent).toBe("Hệ thống tạm gián đoạn, thử lại sau");
  });

  it("sends nothing for an empty name", async () => {
    const user = openDashboard();
    await user.click(await screen.findByRole("button", { name: "Thêm con" }));
    expect(fetchMock.mock.calls.some(([, i]) => i?.method === "POST" && i.body)).toBe(false);
    expect(screen.getByLabelText("Tên của bé").getAttribute("aria-invalid")).toBe("true");
  });
});

describe("alerts (CM-67)", () => {
  const ALERT = {
    id: "a1",
    child_id: "c1",
    type: "OUT_OF_AREA",
    status: "PENDING",
    created_at: "2026-12-03T08:00:00.000Z",
    delivered_at: null,
    acked_at: null,
  };
  const push = (event: string, ...args: unknown[]) => act(() => socket.handlers[event]!(...args));
  const openDashboard = async () => {
    children = [{ id: "c1", name: "Bé An", device_external_id: "phone-child-a" }];
    session = true;
    open("/dashboard");
    await screen.findByText("Bé An");
  };

  it("AC8: shows a pushed alert once even when it arrives twice, and confirms each delivery", async () => {
    await openDashboard();
    const delivered = vi.fn();
    push("alert:new", ALERT, delivered);
    push("alert:new", ALERT, delivered);
    const list = screen.getByRole("list", { name: "Cảnh báo" });
    expect(list.querySelectorAll("li")).toHaveLength(1);
    expect(list.textContent).toContain("Bé An");
    expect(list.textContent).toContain("Ra khỏi vùng an toàn");
    expect(delivered).toHaveBeenCalledTimes(2);
  });

  it("alert:updated replaces the shown alert", async () => {
    await openDashboard();
    push("alert:new", ALERT, () => {});
    push("alert:updated", { ...ALERT, status: "DELIVERED", delivered_at: "2026-12-03T08:00:01.000Z" });
    const list = screen.getByRole("list", { name: "Cảnh báo" });
    expect(list.querySelectorAll("li")).toHaveLength(1);
    expect(list.textContent).toContain("Đã nhận");
  });

  it("opens a websocket-only socket with credentials", async () => {
    await openDashboard();
    expect(io.calls).toEqual([[undefined, { transports: ["websocket"], withCredentials: true }]]);
  });

  it("retries a refused socket with a new one and shows the outage message until it connects", async () => {
    await openDashboard();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      push("connect_error", new Error("websocket error"));
      expect(screen.getByRole("alert").textContent).toBe("Hệ thống tạm gián đoạn, thử lại sau");
      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(io.calls).toHaveLength(1);
      act(() => void vi.advanceTimersByTime(3000));
      expect(io.calls).toHaveLength(2);
      push("connect");
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // D7-8: the server refuses the handshake without a reason, so the client asks the API whether the session ended.
  it("goes to the login page when the socket is refused and the session ended", async () => {
    await openDashboard();
    session = false;
    push("connect_error", new Error("websocket error"));
    expect(await screen.findByRole("heading", { name: "Đăng nhập" })).toBeTruthy();
  });

  it("stays on the dashboard when the socket is refused but the session is valid", async () => {
    await openDashboard();
    push("connect_error", new Error("websocket error"));
    await waitFor(() => expect(calls("/api/auth/me")).toBe(2));
    expect(screen.getByRole("button", { name: "Đăng xuất" })).toBeTruthy();
  });

  it("disconnects its socket on logout", async () => {
    await openDashboard();
    await userEvent.setup().click(screen.getByRole("button", { name: "Đăng xuất" }));
    await screen.findByRole("heading", { name: "Đăng nhập" });
    expect(socket.disconnect).toHaveBeenCalled();
  });
});

describe("B6 dashboard", () => {
  const C1 = { id: "c1", name: "Bé An", device_external_id: "phone-child-a" };
  const ALERT: Alert = {
    id: "a1",
    child_id: "c1",
    type: "OUT_OF_AREA",
    status: "PENDING",
    created_at: "2026-12-03T08:00:00.000Z",
    delivered_at: null,
    acked_at: null,
  };
  const FRESH: ChildStatus = {
    monitoring_enabled: true,
    decision: "INSIDE",
    decided_at: "2026-12-03T08:00:00.000Z",
    fix: { lat: 10.7721, lon: 106.6602 },
    fix_recorded_at: "2026-12-03T08:00:00.000Z",
    fix_age_s: 3,
    stale: false,
    reason: null,
  };
  const push = (event: string, ...args: unknown[]) => act(() => socket.handlers[event]!(...args));
  const requests = (method: string, url: string) => fetchMock.mock.calls.filter(([u, i]) => u === url && (i?.method ?? "GET") === method);
  const pick = (lat: number, lon: number) => act(() => map.props!.onPick({ lat, lon }));
  async function openDashboard() {
    children = [{ ...C1 }];
    session = true;
    open("/dashboard");
    await screen.findByText("Bé An");
    await waitFor(() => expect(requests("GET", "/api/children/c1/alerts").length).toBeGreaterThan(0));
    return userEvent.setup();
  }
  const badge = () => document.querySelector(".badge")!.textContent;

  describe("CM-21 map and area", () => {
    it("AC1: a drawn circle is saved and shows again, the same, after a refresh", async () => {
      const user = await openDashboard();
      pick(10.77, 106.66);
      await user.type(screen.getByLabelText("Bán kính (m)"), "200");
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      const saved = { kind: "circle", center: { lat: 10.77, lon: 106.66 }, radius_m: 200 };
      await waitFor(() => expect(map.props!.area).toEqual(saved));
      expect(JSON.parse(String(requests("PUT", "/api/children/c1/area")[0]![1].body))).toEqual(saved);
      cleanup();
      open("/dashboard");
      await waitFor(() => expect(map.props?.area).toEqual(saved));
    });

    it("AC1: a quad takes 4 clicks in order; Xoá điểm restarts", async () => {
      const user = await openDashboard();
      await user.selectOptions(screen.getByLabelText("Hình dạng vùng"), "quad");
      pick(9, 9);
      await user.click(screen.getByRole("button", { name: "Xoá điểm" }));
      const corners = [
        { lat: 10.77, lon: 106.66 },
        { lat: 10.77, lon: 106.67 },
        { lat: 10.78, lon: 106.67 },
        { lat: 10.78, lon: 106.66 },
      ];
      for (const c of corners) pick(c.lat, c.lon);
      expect(screen.getByText("Đã chọn 4/4 góc")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      await waitFor(() => expect(map.props!.area).toEqual({ kind: "quad", corners }));
    });

    it("AC2: a radius of 300 m or more asks first; Huỷ sends nothing, Lưu saves", async () => {
      const user = await openDashboard();
      pick(10.77, 106.66);
      await user.type(screen.getByLabelText("Bán kính (m)"), "450");
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      expect(screen.getByRole("alertdialog").textContent).toContain("Bán kính 450 m, lớn hơn 300 m. Vẫn lưu?");
      await user.click(screen.getByRole("button", { name: "Huỷ" }));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(requests("PUT", "/api/children/c1/area")).toHaveLength(0);
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      await user.click(screen.getByRole("button", { name: "Lưu" }));
      await waitFor(() => expect(requests("PUT", "/api/children/c1/area")).toHaveLength(1));
    });

    it("AC2: 299 m saves without asking", async () => {
      const user = await openDashboard();
      pick(10.77, 106.66);
      await user.type(screen.getByLabelText("Bán kính (m)"), "299");
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      await waitFor(() => expect(requests("PUT", "/api/children/c1/area")).toHaveLength(1));
    });

    it.each([
      ["9", "Bán kính phải từ 10 đến 5000 m"],
      ["5001", "Bán kính phải từ 10 đến 5000 m"],
    ])("D6-9: radius %s gives a Vietnamese error and sends nothing", async (r, message) => {
      const user = await openDashboard();
      pick(10.77, 106.66);
      await user.type(screen.getByLabelText("Bán kính (m)"), r);
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      expect(screen.getByRole("alert").textContent).toBe(message);
      expect(requests("PUT", "/api/children/c1/area")).toHaveLength(0);
    });

    it("D6-9: a quad with fewer than 4 corners sends nothing", async () => {
      const user = await openDashboard();
      await user.selectOptions(screen.getByLabelText("Hình dạng vùng"), "quad");
      pick(1, 1);
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      expect(screen.getByRole("alert").textContent).toBe("Bấm đủ 4 góc trên bản đồ");
      expect(requests("PUT", "/api/children/c1/area")).toHaveLength(0);
    });

    it.each([
      [{ code: "VALIDATION", message: "corners: the quad edges must not cross or touch", details: { field: "corners", reason: "QUAD_SELF_CROSSING" } }, "Các cạnh của tứ giác không được cắt nhau"],
      [{ code: "VALIDATION", message: "Unexpected token" }, "Vùng không hợp lệ, hãy vẽ lại"],
    ])("D6-9: a server 400 maps to Vietnamese and hides the server text", async (reply, message) => {
      override = (url, init) => (url === "/api/children/c1/area" && init?.method === "PUT" ? json(400, reply) : undefined);
      const user = await openDashboard();
      pick(10.77, 106.66);
      await user.type(screen.getByLabelText("Bán kính (m)"), "100");
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      expect((await screen.findByRole("alert")).textContent).toBe(message);
      expect(document.body.textContent).not.toContain(reply.message);
    });

    it("AC3: the label follows the toggle and monitoring:changed", async () => {
      const user = await openDashboard();
      expect(await screen.findByText("ĐANG TẮT")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Bật giám sát cho Bé An" }));
      expect(await screen.findByText("ĐANG BẬT")).toBeTruthy();
      expect(JSON.parse(String(requests("PUT", "/api/children/c1/monitoring")[0]![1].body))).toEqual({ enabled: true });
      monitoring.c1 = false;
      push("monitoring:changed", { child_id: "c1", enabled: false });
      expect(screen.getByText("ĐANG TẮT")).toBeTruthy();
    });

    it("AC3: saving an area while off prompts to turn monitoring on, and its button does", async () => {
      const user = await openDashboard();
      await screen.findByText("ĐANG TẮT");
      pick(10.77, 106.66);
      await user.type(screen.getByLabelText("Bán kính (m)"), "100");
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      expect(await screen.findByText("Giám sát đang tắt. Bật giám sát?")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Bật giám sát" }));
      expect(await screen.findByText("ĐANG BẬT")).toBeTruthy();
      expect(screen.queryByText("Giám sát đang tắt. Bật giám sát?")).toBeNull();
    });

    it("AC3: saving while on gives no prompt", async () => {
      monitoring.c1 = true;
      const user = await openDashboard();
      await screen.findByText("ĐANG BẬT");
      pick(10.77, 106.66);
      await user.type(screen.getByLabelText("Bán kính (m)"), "100");
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      await waitFor(() => expect(map.props!.area).toBeTruthy());
      expect(screen.queryByText("Giám sát đang tắt. Bật giám sát?")).toBeNull();
    });
  });

  describe("CM-36 realtime status", () => {
    afterEach(() => vi.useRealTimers());

    it("AC4: badge and 'cập nhật N giây trước' that counts up; a push replaces it", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      statuses.c1 = FRESH;
      await openDashboard();
      await waitFor(() => expect(badge()).toBe("Trong vùng (INSIDE)"));
      expect(document.body.textContent).toContain("cập nhật 3 giây trước");
      act(() => void vi.advanceTimersByTime(2000));
      expect(document.body.textContent).toContain("cập nhật 5 giây trước");
      push("child:status", { ...FRESH, decision: "OUTSIDE", fix_age_s: 1, child_id: "c1" });
      expect(badge()).toBe("Ngoài vùng (OUTSIDE)");
      expect(document.body.textContent).toContain("cập nhật 1 giây trước");
    });

    it("AC5/SAF-1: with no new push the fix ages past 60 s: UNKNOWN, 'Vị trí cũ', dimmed marker", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      statuses.c1 = { ...FRESH, fix_age_s: 58 };
      await openDashboard();
      await waitFor(() => expect(badge()).toBe("Trong vùng (INSIDE)"));
      expect(map.props!.stale).toBe(false);
      act(() => void vi.advanceTimersByTime(3000));
      expect(badge()).toBe("Không xác định (UNKNOWN)");
      expect(screen.getByText("Vị trí cũ")).toBeTruthy();
      expect(map.props!.stale).toBe(true);
      expect(map.props!.fix).toEqual(FRESH.fix);
    });

    it("UNKNOWN before any status and for a decision-less status", async () => {
      await openDashboard();
      expect(badge()).toBe("Không xác định (UNKNOWN)");
      expect(document.body.textContent).not.toContain("cập nhật");
    });

    it("AC6: GPS_UNAVAILABLE shows 'Giám sát tạm gián đoạn' until a good status comes", async () => {
      statuses.c1 = { ...FRESH, decision: "UNKNOWN", reason: "GPS_UNAVAILABLE" };
      await openDashboard();
      expect((await screen.findByRole("alert")).textContent).toBe("Giám sát tạm gián đoạn");
      expect(badge()).toBe("Không xác định (UNKNOWN)");
      push("child:status", { ...FRESH, child_id: "c1" });
      expect(screen.queryByText("Giám sát tạm gián đoạn")).toBeNull();
    });

    it("D6-1: every socket connect reloads the status and the alerts", async () => {
      await openDashboard();
      const before = requests("GET", "/api/children/c1/status").length;
      push("connect");
      await waitFor(() => expect(requests("GET", "/api/children/c1/status").length).toBe(before + 1));
      expect(requests("GET", "/api/children/c1/alerts").length).toBe(before + 1);
    });
  });

  describe("review round 1", () => {
    afterEach(() => vi.useRealTimers());
    const later = (ms: number, body: unknown) => new Promise<Response>((r) => setTimeout(() => r(json(200, body)), ms));

    it("#2: a GET status that answers 5 s late is aged from the moment it was sent", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      monitoring.c1 = true;
      override = (url) => (url === "/api/children/c1/status" ? later(5000, { ...FRESH, fix_age_s: 50 }) : undefined);
      await openDashboard();
      await act(() => vi.advanceTimersByTimeAsync(5000));
      await waitFor(() => expect(badge()).toBe("Trong vùng (INSIDE)"));
      expect(document.body.textContent).toMatch(/cập nhật 5[56] giây trước/);
      await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(badge()).toBe("Không xác định (UNKNOWN)");
    });

    it("#2: a GET status sent before a push and answered after it does not replace the push", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      monitoring.c1 = true;
      override = (url) => (url === "/api/children/c1/status" ? later(3000, FRESH) : undefined);
      await openDashboard();
      push("child:status", { ...FRESH, decision: "UNKNOWN", reason: "GPS_UNAVAILABLE", child_id: "c1" });
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(badge()).toBe("Không xác định (UNKNOWN)");
      expect(screen.getByText("Giám sát tạm gián đoạn")).toBeTruthy();
    });

    it("#3: turning monitoring off shows UNKNOWN at once, with no push", async () => {
      statuses.c1 = FRESH;
      monitoring.c1 = true;
      const user = await openDashboard();
      await waitFor(() => expect(badge()).toBe("Trong vùng (INSIDE)"));
      await user.click(screen.getByRole("button", { name: "Tắt giám sát cho Bé An" }));
      await waitFor(() => expect(badge()).toBe("Không xác định (UNKNOWN)"));
    });

    it("#5: the label comes from the status when GET monitoring fails, and from each push", async () => {
      override = (url) => (url === "/api/children/c1/monitoring" ? json(503, { code: "DEGRADED", message: "x" }) : undefined);
      statuses.c1 = FRESH;
      await openDashboard();
      expect(await screen.findByText("ĐANG BẬT")).toBeTruthy();
      push("child:status", { ...OFF_STATUS, child_id: "c1" });
      expect(screen.getByText("ĐANG TẮT")).toBeTruthy();
    });

    it("#6: the 'turn on' prompt follows only a save made while off", async () => {
      const user = await openDashboard();
      await screen.findByText("ĐANG TẮT");
      pick(10.77, 106.66);
      await user.type(screen.getByLabelText("Bán kính (m)"), "100");
      await user.click(screen.getByRole("button", { name: "Lưu vùng" }));
      await user.click(await screen.findByRole("button", { name: "Bật giám sát" }));
      await screen.findByText("ĐANG BẬT");
      push("monitoring:changed", { child_id: "c1", enabled: false });
      expect(screen.getByText("ĐANG TẮT")).toBeTruthy();
      expect(screen.queryByText("Giám sát đang tắt. Bật giám sát?")).toBeNull();
    });

    it("#9: a successful ack clears the outage line of a failed one", async () => {
      alertList = [{ ...ALERT }];
      let fail = true;
      override = (url) => (url === "/api/alerts/a1/ack" && fail ? json(503, { code: "DEGRADED", message: "x" }) : undefined);
      const user = await openDashboard();
      await user.click(await screen.findByRole("button", { name: "Tôi đã biết" }));
      expect(await screen.findByText("Hệ thống tạm gián đoạn, thử lại sau")).toBeTruthy();
      fail = false;
      await user.click(screen.getByRole("button", { name: "Tôi đã biết" }));
      await waitFor(() => expect(screen.queryByText("Hệ thống tạm gián đoạn, thử lại sau")).toBeNull());
      expect(screen.queryByRole("list", { name: "Cảnh báo" })).toBeNull();
    });
  });

  describe("CM-37 alert banner", () => {
    // CM-77 AC9 (D10-10): the same banner rules hold for a lost signal and a monitoring fault.
    it.each([
      ["OUT_OF_AREA", "Ra khỏi vùng an toàn"],
      ["SIGNAL_LOST", "Mất tín hiệu"],
      ["MONITORING_FAULT", "Lỗi hệ thống giám sát"],
    ] as const)("AC7: an open %s alert loaded over REST shows after a refresh; only 'Tôi đã biết' hides it", async (type, label) => {
      alertList = [{ ...ALERT, type }];
      const user = await openDashboard();
      const banner = await screen.findByRole("list", { name: "Cảnh báo" });
      expect(banner.textContent).toContain(label);
      expect(banner.querySelectorAll("button")).toHaveLength(1);
      await user.keyboard("{Escape}");
      await user.click(document.body);
      expect(screen.getByRole("list", { name: "Cảnh báo" })).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Tôi đã biết" }));
      await waitFor(() => expect(screen.queryByRole("list", { name: "Cảnh báo" })).toBeNull());
      expect(requests("POST", "/api/alerts/a1/ack")).toHaveLength(1);
    });

    it("AC7: an ack in another tab hides the banner; a late alert:new does not bring it back", async () => {
      await openDashboard();
      push("alert:new", ALERT, () => {});
      expect(screen.getByRole("list", { name: "Cảnh báo" })).toBeTruthy();
      push("alert:updated", { ...ALERT, status: "ACKED", delivered_at: "2026-12-03T08:00:01.000Z", acked_at: "2026-12-03T08:00:05.000Z" });
      expect(screen.queryByRole("list", { name: "Cảnh báo" })).toBeNull();
      push("alert:new", ALERT, () => {});
      expect(screen.queryByRole("list", { name: "Cảnh báo" })).toBeNull();
    });

    it("a CANCELLED alert leaves the banner; an ack answered 409 does too", async () => {
      alertList = [{ ...ALERT }];
      const user = await openDashboard();
      await screen.findByRole("list", { name: "Cảnh báo" });
      alertList[0]!.status = "CANCELLED";
      await user.click(screen.getByRole("button", { name: "Tôi đã biết" }));
      await waitFor(() => expect(screen.queryByRole("list", { name: "Cảnh báo" })).toBeNull());
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("AC8: 'Bật âm thanh' unlocks a beep every 5 s while an alert is open, none after the ack", async () => {
      const beeps: number[] = [];
      class FakeAudio {
        currentTime = 0;
        destination = {};
        resume = vi.fn(async () => {});
        close = vi.fn(async () => {});
        createOscillator() {
          beeps.push(Date.now());
          return { frequency: { value: 0 }, connect: (n: unknown) => n, start() {}, stop() {} };
        }
        createGain() {
          return { gain: { value: 0 }, connect: (n: unknown) => n };
        }
      }
      vi.stubGlobal("AudioContext", FakeAudio);
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        alertList = [{ ...ALERT }];
        const user = await openDashboard();
        await screen.findByRole("list", { name: "Cảnh báo" });
        expect(beeps).toHaveLength(0);
        await user.click(screen.getByRole("button", { name: "Bật âm thanh" }));
        expect(screen.queryByRole("button", { name: "Bật âm thanh" })).toBeNull();
        expect(beeps).toHaveLength(1);
        act(() => void vi.advanceTimersByTime(10_000));
        expect(beeps).toHaveLength(3);
        expect(beeps[2]! - beeps[1]!).toBeGreaterThanOrEqual(5000);
        await user.click(screen.getByRole("button", { name: "Tôi đã biết" }));
        await waitFor(() => expect(screen.queryByRole("list", { name: "Cảnh báo" })).toBeNull());
        const count = beeps.length;
        act(() => void vi.advanceTimersByTime(15_000));
        expect(beeps).toHaveLength(count);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("CM-68 alert history", () => {
    it("AC9: newest first with created/delivered/acked times or a dash; CANCELLED is dimmed", async () => {
      alertList = [
        { ...ALERT, id: "a1", status: "ACKED", delivered_at: "2026-12-03T08:00:01.000Z", acked_at: "2026-12-03T08:00:05.000Z" },
        { ...ALERT, id: "a2", type: "SIGNAL_LOST", status: "CANCELLED", created_at: "2026-12-03T09:00:00.000Z" },
      ];
      await openDashboard();
      const list = await screen.findByRole("list", { name: "Lịch sử cảnh báo của Bé An" });
      const rows = [...list.querySelectorAll("li")];
      expect(rows.map((r) => r.textContent?.split(" ")[0])).toEqual(["Mất", "Ra"]);
      expect(rows[0]!.className).toBe("dimmed");
      expect(rows[0]!.textContent).toContain("Nhận — · Xác nhận —");
      expect(rows[1]!.className).toBe("");
      expect(rows[1]!.textContent).toMatch(/Tạo \d\d\/12 \d\d:00:00 · Nhận \d\d\/12 \d\d:00:01 · Xác nhận \d\d\/12 \d\d:00:05/);
      push("alert:updated", { ...alertList[1]!, status: "ACKED" });
      expect(screen.getByRole("list", { name: "Lịch sử cảnh báo của Bé An" }).querySelector("li")!.className).toBe("dimmed");
    });
  });

  it("D6-13: every request carries a 5 s timeout signal", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await openDashboard();
    expect(timeout).toHaveBeenCalledWith(5000);
    expect(fetchMock.mock.calls.every(([, i]) => i?.signal instanceof AbortSignal)).toBe(true);
    timeout.mockRestore();
  });
});
