export interface Fix {
  device_id: string;
  lat: number;
  lon: number;
  recorded_at: string;
}
export type RejectReason = "NULL" | "RANGE" | "DEVICE" | "STALE" | "FUTURE" | "JUMP";
export interface FixContext {
  deviceId: string;
  now: number;
  previous?: Fix;
}
export type Gate = { ok: true; fix: Fix } | { ok: false; decision: { result: "UNKNOWN"; reason: string } };

// CM-54 §2.
const MAX_AGE_MS = 60_000;
const MAX_SKEW_MS = 5_000;
const MAX_SPEED_MPS = 55;
// The worker may not import checker code, so the checkers' haversine is duplicated here.
const EARTH_RADIUS_M = 6_371_008.8;

export function validateFix(
  fix: Partial<Record<keyof Fix, unknown>> | null | undefined,
  { deviceId, now, previous }: FixContext,
): { ok: true } | { ok: false; reason: RejectReason } {
  const reject = (reason: RejectReason) => ({ ok: false as const, reason });
  const lat = fix?.lat;
  const lon = fix?.lon;
  const time = typeof fix?.recorded_at === "string" ? Date.parse(fix.recorded_at) : Number.NaN;
  if (typeof lat !== "number" || typeof lon !== "number" || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return reject("NULL");
  }
  if (!Number.isFinite(time)) return reject("NULL");
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return reject("RANGE");
  if (typeof fix?.device_id !== "string" || fix.device_id.toLowerCase() !== deviceId.toLowerCase()) {
    return reject("DEVICE");
  }
  const previousTime = previous ? Date.parse(previous.recorded_at) : Number.NaN;
  // Negated, so a NaN or missing `now` rejects the fix instead of letting old data through (SAF-1).
  if (!(now - time <= MAX_AGE_MS) || time < previousTime) return reject("STALE");
  if (!(time <= now + MAX_SKEW_MS)) return reject("FUTURE");
  if (previous) {
    const metres = distanceM(previous, { lat, lon });
    const seconds = (time - previousTime) / 1000;
    if (metres > 0 && (seconds === 0 || metres / seconds > MAX_SPEED_MPS)) return reject("JUMP");
  }
  return { ok: true };
}

export function gateFix(response: { status: string; fix?: unknown } | null | undefined, ctx: FixContext): Gate {
  if (!response) return { ok: false, decision: { result: "UNKNOWN", reason: "GPS_BAD_RESPONSE" } };
  if (response.status !== "OK") return { ok: false, decision: { result: "UNKNOWN", reason: `GPS_${response.status}` } };
  const verdict = validateFix(response.fix as Partial<Fix> | undefined, ctx);
  if (!verdict.ok) return { ok: false, decision: { result: "UNKNOWN", reason: `FIX_${verdict.reason}` } };
  return { ok: true, fix: response.fix as Fix };
}

function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}
