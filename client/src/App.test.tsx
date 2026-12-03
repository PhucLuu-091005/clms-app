// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

const PARENT = { id: "p1", email: "parent.a@clms.test" };
const GOOD = "Correct-pass-1";

function json(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

let session: boolean;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  session = false;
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
    expect((await screen.findByRole("alert")).textContent).toBe("Hệ thống tạm gián đoạn, thử lại sau");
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
