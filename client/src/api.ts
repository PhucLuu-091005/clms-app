import type { ApiError, Credentials, Parent } from "@clms/shared";

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly body?: ApiError,
  ) {
    super(body?.message ?? `HTTP ${status}`);
  }
}

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: init.body ? { "Content-Type": "application/json" } : undefined,
  });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => undefined);
  if (!res.ok) {
    // Login answers 401 for a wrong password, so only other calls mean an expired session.
    if (res.status === 401 && !path.startsWith("/auth/login")) onUnauthorized();
    throw new ApiFailure(res.status, body);
  }
  return body as T;
}

const post = (path: string, body?: unknown) =>
  request<Parent>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });

export const api = {
  me: () => request<Parent>("/auth/me"),
  login: (c: Credentials) => post("/auth/login", c),
  register: (c: Credentials) => post("/auth/register", c),
  logout: () => request<void>("/auth/logout", { method: "POST" }),
};

export function messageFor(err: unknown): string {
  if (err instanceof ApiFailure) {
    if (err.status === 401) return "Email hoặc mật khẩu không đúng";
    if (err.status === 409) return "Email này đã được dùng";
    if (err.status === 400 && err.body?.message) return err.body.message;
  }
  return "Hệ thống tạm gián đoạn, thử lại sau";
}
