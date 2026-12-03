export type Status = "OK" | "TIMEOUT" | "UPSTREAM_ERROR" | "BAD_RESPONSE" | "NOT_FOUND" | "CIRCUIT_OPEN";
export interface Fix {
  device_id: string;
  lat: number;
  lon: number;
  recorded_at: string;
}
export interface FixResult {
  status: Status;
  fix?: Fix;
  attempts: number;
  elapsed_ms: number;
}

// CM-54 §2: 400 ms per call, 1 retry, 600 ms in total (F-5 needs position + check < 1 s).
const ATTEMPT_MS = 400;
const BUDGET_MS = 600;
const MIN_RETRY_MS = 50;
// A fix is about 100 bytes; the cap keeps a faulty upstream from filling the adapter's memory.
const MAX_BODY_BYTES = 64 * 1024;
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;

export async function fetchFix(baseUrl: string, deviceId: string): Promise<FixResult> {
  const url = `${baseUrl.replace(/\/$/, "")}/devices/${encodeURIComponent(deviceId)}/latest`;
  const start = performance.now();
  let outcome = await attempt(url, deviceId, ATTEMPT_MS);
  let attempts = 1;
  const left = BUDGET_MS - (performance.now() - start);
  if (outcome.status !== "OK" && outcome.status !== "NOT_FOUND" && left >= MIN_RETRY_MS) {
    outcome = await attempt(url, deviceId, Math.floor(Math.min(ATTEMPT_MS, left)));
    attempts = 2;
  }
  return { ...outcome, attempts, elapsed_ms: Math.round(performance.now() - start) };
}

async function attempt(url: string, deviceId: string, timeoutMs: number): Promise<Pick<FixResult, "status" | "fix">> {
  try {
    // The signal also bounds reading the body, so a server that stalls mid-body still times out.
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) {
      await res.body?.cancel();
      return { status: "NOT_FOUND" };
    }
    if (!res.ok) {
      await res.body?.cancel();
      return { status: "UPSTREAM_ERROR" };
    }
    const text = await readCapped(res);
    const fix = text === undefined ? undefined : parseFix(text, deviceId);
    return fix ? { status: "OK", fix } : { status: "BAD_RESPONSE" };
  } catch (err) {
    return { status: (err as Error).name === "TimeoutError" ? "TIMEOUT" : "UPSTREAM_ERROR" };
  }
}

async function readCapped(res: Response): Promise<string | undefined> {
  if (Number(res.headers.get("content-length")) > MAX_BODY_BYTES || !res.body) {
    await res.body?.cancel();
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Shape only: range, age and jump checks belong to CM-63 so the SAF-1 rules stay in one place (D23-4).
function parseFix(text: string, deviceId: string): Fix | undefined {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof body !== "object" || body === null) return undefined;
  const { device_id, lat, lon, recorded_at } = body;
  // CM-60 lower-cases ids, while gps-cloud may echo the export file's case.
  if (typeof device_id !== "string" || device_id.toLowerCase() !== deviceId.toLowerCase()) return undefined;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  // An unparseable time makes a later age check compare against NaN and pass as fresh (SAF-1).
  if (typeof recorded_at !== "string" || !ISO_UTC.test(recorded_at) || Number.isNaN(Date.parse(recorded_at))) {
    return undefined;
  }
  return { device_id, lat: lat as number, lon: lon as number, recorded_at };
}
