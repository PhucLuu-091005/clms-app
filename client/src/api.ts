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

// D7-6: the own origin ("" = same-origin URL) first, then the other entry points of the build.
const origins = [
  "",
  ...String(import.meta.env.VITE_ENTRY_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o && o !== location.origin),
];
let current = "";

export const entryOrigin = () => current;

// Moves only when `origin` is still the current one, so two callers that saw the same failure move once.
export function leaveEntry(origin: string) {
  if (origin === current) current = origins[(origins.indexOf(origin) + 1) % origins.length]!;
}

const GATEWAY_ERRORS = [502, 503, 504];
// B7-R5: a browser cannot tell a refused connection from a reset after the request was sent, so a network error
// resends only what is safe to repeat: GET, PUT (the PUT routes set a state) and these POSTs. POST /children is not.
const REPEAT_SAFE_POST = /^\/(auth\/login|auth\/logout|alerts\/[^/]+\/ack)$/;

async function send(path: string, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const origin = current;
    const last = attempt > 0 || origins.length < 2;
    try {
      const res = await fetch(`${origin}/api${path}`, {
        ...init,
        headers: init.body ? { "Content-Type": "application/json" } : undefined,
        credentials: "include",
        // SEC-3: a hung server turns into the outage message after 5 s instead of a page that waits forever.
        signal: AbortSignal.timeout(5000),
      });
      // nginx answers these in HTML when no server behind it answers; the API's own 503 (DEGRADED) is JSON and final.
      if (last || !GATEWAY_ERRORS.includes(res.status) || res.headers.get("content-type")?.includes("json")) return res;
    } catch (err) {
      const method = init.method ?? "GET";
      // A timed-out POST or PUT may have reached a server, so only a GET is sent again.
      const repeat = (err as Error).name === "TimeoutError" ? method === "GET" : method !== "POST" || REPEAT_SAFE_POST.test(path);
      if (last || !repeat) throw err;
    }
    leaveEntry(origin);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await send(path, init);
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
