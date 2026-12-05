import type { Alert, AlertStatus, AlertType, Area, AreaValidationReason, ChildStatus, DecisionResult, Point } from "@clms/shared";

export const ALERT_TYPE: Record<AlertType, string> = {
  OUT_OF_AREA: "Ra khỏi vùng an toàn",
  SIGNAL_LOST: "Mất tín hiệu",
  MONITORING_FAULT: "Lỗi hệ thống giám sát",
};
export const ALERT_STATUS: Record<AlertStatus, string> = {
  PENDING: "Mới",
  DELIVERED: "Đã nhận",
  ACKED: "Đã xác nhận",
  CANCELLED: "Đã huỷ",
};
export const BADGE: Record<DecisionResult, string> = {
  INSIDE: "Trong vùng (INSIDE)",
  OUTSIDE: "Ngoài vùng (OUTSIDE)",
  UNKNOWN: "Không xác định (UNKNOWN)",
};

export interface Draft {
  kind: Area["kind"];
  points: Point[];
}

const RADIUS_ERROR = "Bán kính phải từ 10 đến 5000 m";
const AREA_ERRORS: Record<AreaValidationReason, string> = {
  RADIUS_RANGE: RADIUS_ERROR,
  COORD_RANGE: "Toạ độ nằm ngoài phạm vi bản đồ (vĩ độ từ -85 đến 85)",
  NOT_FINITE: "Toạ độ hoặc bán kính không phải là số hợp lệ",
  QUAD_CORNERS: "Tứ giác cần đúng 4 góc",
  QUAD_SELF_CROSSING: "Các cạnh của tứ giác không được cắt nhau",
  QUAD_DEGENERATE: "Tứ giác có góc trùng nhau hoặc ba góc thẳng hàng",
  AREA_TOO_LARGE: "Vùng quá lớn: tối đa 5000 m",
  AREA_TOO_SMALL: "Vùng quá nhỏ: tối thiểu 314 m²",
  KIND: "Chọn hình tròn hoặc tứ giác",
};

// A 400 without a known reason (e.g. malformed JSON) still gets Vietnamese text, never the server's English.
export const areaError = (details: Record<string, unknown> | undefined): string =>
  AREA_ERRORS[details?.reason as AreaValidationReason] ?? "Vùng không hợp lệ, hãy vẽ lại";

export const addPoint = (d: Draft, p: Point): Draft =>
  d.kind === "circle" ? { ...d, points: [p] } : { ...d, points: d.points.length < 4 ? [...d.points, p] : d.points };

// Same limits as the server, which stays the authority (D6-9). Returns the Vietnamese error on failure.
export function buildArea(d: Draft, radiusText: string): Area | string {
  if (d.kind === "quad") {
    const [a, b, c, e] = d.points;
    return a && b && c && e && d.points.length === 4 ? { kind: "quad", corners: [a, b, c, e] } : "Bấm đủ 4 góc trên bản đồ";
  }
  const center = d.points[0];
  if (!center) return "Bấm lên bản đồ để chọn tâm";
  const radius_m = radiusText.trim() === "" ? NaN : Number(radiusText);
  if (!Number.isFinite(radius_m) || radius_m < 10 || radius_m > 5000) return RADIUS_ERROR;
  return { kind: "circle", center, radius_m };
}

export interface Shown {
  decision: DecisionResult;
  age: number | null;
  stale: boolean;
  reason: ChildStatus["reason"];
  fix: Point | null;
}

// DP-6: a dead worker sends no push, so the client ages the last status itself and never keeps showing an old INSIDE.
// `since` is when the status was asked for (or pushed) and the seconds round up, so a slow answer only ages it sooner.
// `monitoring` is the client's own state: after a PUT off, no push may come to replace the last INSIDE.
export function effectiveStatus(s: ChildStatus | undefined, since: number, now: number, monitoring?: boolean): Shown {
  if (!s) return { decision: "UNKNOWN", age: null, stale: true, reason: null, fix: null };
  const age = s.fix_age_s === null ? null : s.fix_age_s + Math.max(0, Math.ceil((now - since) / 1000));
  const stale = s.stale || age === null || age > 60;
  const decided = s.decision === "INSIDE" || s.decision === "OUTSIDE";
  const off = monitoring === false;
  return {
    decision: decided && !stale && !off ? s.decision! : "UNKNOWN",
    age,
    stale,
    reason: off ? "MONITORING_OFF" : (s.reason ?? (stale ? "STALE_FIX" : null)),
    fix: s.fix,
  };
}

const RANK = { PENDING: 0, DELIVERED: 1, ACKED: 2 } as const;

// Pushes and REST answers arrive in any order (RUN-NOTES B4/B5): keep the furthest status and treat CANCELLED as final,
// so a late alert:new (always PENDING) never brings back a banner that was acknowledged or cancelled.
export function mergeAlert(held: Alert | undefined, incoming: Alert): Alert {
  if (!held) return incoming;
  if (held.status === "CANCELLED") return held;
  if (incoming.status === "CANCELLED") return incoming;
  return RANK[incoming.status] >= RANK[held.status] ? incoming : held;
}

export const isOpen = (a: Alert) => a.status === "PENDING" || a.status === "DELIVERED";

const pad = (n: number) => String(n).padStart(2, "0");
export function formatTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
