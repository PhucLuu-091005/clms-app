import type { Alert, ApiError, Area, AreaConfig, Child, ChildStatus, Credentials, MonitoringState, Parent } from "@clms/shared";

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
    // SEC-3: a hung server turns into the outage message after 5 s instead of a page that waits forever.
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => undefined);
  if (!res.ok) {
    // Login answers 401 for a wrong password and AuthProvider handles me() itself.
    if (res.status === 401 && !path.startsWith("/auth/login") && path !== "/auth/me") onUnauthorized();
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
  children: () => request<Child[]>("/children"),
  addChild: (name: string) =>
    request<Child>("/children", { method: "POST", body: JSON.stringify({ name }) }),
  linkDevice: (childId: string, external_id: string) =>
    request<Child>(`/children/${childId}/device`, { method: "PUT", body: JSON.stringify({ external_id }) }),
  area: (childId: string) => request<AreaConfig>(`/children/${childId}/area`),
  saveArea: (childId: string, area: Area) =>
    request<AreaConfig>(`/children/${childId}/area`, { method: "PUT", body: JSON.stringify(area) }),
  monitoring: (childId: string) => request<MonitoringState>(`/children/${childId}/monitoring`),
  setMonitoring: (childId: string, enabled: boolean) =>
    request<MonitoringState>(`/children/${childId}/monitoring`, { method: "PUT", body: JSON.stringify({ enabled }) }),
  status: (childId: string) => request<ChildStatus>(`/children/${childId}/status`),
  alerts: (childId: string) => request<Alert[]>(`/children/${childId}/alerts`),
  ack: (alertId: string) => request<Alert>(`/alerts/${alertId}/ack`, { method: "POST" }),
};

export const OUTAGE = "Hệ thống tạm gián đoạn, thử lại sau";

export function messageFor(err: unknown): string {
  if (err instanceof ApiFailure) {
    if (err.status === 401) return "Email hoặc mật khẩu không đúng";
    if (err.status === 409) return "Email này đã được dùng";
  }
  return OUTAGE;
}
