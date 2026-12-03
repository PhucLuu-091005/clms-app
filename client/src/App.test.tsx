// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

const socket = vi.hoisted(() => ({
  handlers: {} as Record<string, (...args: unknown[]) => void>,
  on(event: string, fn: (...args: unknown[]) => void) {
    this.handlers[event] = fn;
    return this;
  },
  disconnect: (() => {}) as () => void,
  connect: (() => {}) as () => void,
}));
vi.mock("socket.io-client", () => ({ io: () => socket }));

const PARENT = { id: "p1", email: "parent.a@clms.test" };
const GOOD = "Correct-pass-1";

function json(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

let session: boolean;
let children: Array<{ id: string; name: string; device_external_id: string | null }>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  socket.handlers = {};
  socket.disconnect = vi.fn();
  socket.connect = vi.fn();
  session = false;
  children = [];
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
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
    fetchMock.mockImplementationOnce(async () => json(503, { code: "DEGRADED", message: "x" }));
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

  it("retries a socket refused with UNAVAILABLE and shows the outage message until it connects", async () => {
    await openDashboard();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      push("connect_error", new Error("UNAVAILABLE"));
      expect(screen.getByRole("alert").textContent).toBe("Hệ thống tạm gián đoạn, thử lại sau");
      expect(socket.connect).not.toHaveBeenCalled();
      act(() => void vi.advanceTimersByTime(3000));
      expect(socket.connect).toHaveBeenCalledTimes(1);
      push("connect");
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes to the login page when the socket is refused with UNAUTHORIZED", async () => {
    await openDashboard();
    push("connect_error", new Error("UNAUTHORIZED"));
    expect(await screen.findByRole("heading", { name: "Đăng nhập" })).toBeTruthy();
    expect(socket.connect).not.toHaveBeenCalled();
  });

  it("disconnects its socket on logout", async () => {
    await openDashboard();
    await userEvent.setup().click(screen.getByRole("button", { name: "Đăng xuất" }));
    await screen.findByRole("heading", { name: "Đăng nhập" });
    expect(socket.disconnect).toHaveBeenCalled();
  });
});
