// Hand-written from docs/openapi.yaml. contract.test.ts fails when a name drifts.
export type ErrorCode = "VALIDATION" | "UNAUTHORIZED" | "NOT_FOUND" | "CONFLICT" | "RATE_LIMITED" | "DEGRADED" | "INTERNAL";
export interface ApiError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}
export type AreaValidationReason =
  | "RADIUS_RANGE"
  | "COORD_RANGE"
  | "NOT_FINITE"
  | "QUAD_CORNERS"
  | "QUAD_SELF_CROSSING"
  | "QUAD_DEGENERATE"
  | "AREA_TOO_LARGE"
  | "AREA_TOO_SMALL"
  | "KIND";
export interface Credentials { email: string; password: string }
export interface Parent { id: string; email: string }
export interface CreateChildRequest { name: string }
export interface LinkDeviceRequest { external_id: string }
export interface Child { id: string; name: string; device_external_id: string | null }
export interface Point { lat: number; lon: number }
export interface CircleArea { kind: "circle"; center: Point; radius_m: number }
export interface QuadArea { kind: "quad"; corners: [Point, Point, Point, Point] }
export type Area = CircleArea | QuadArea;
export interface AreaConfig { config_version: number; area: Area | null }
export interface MonitoringState { enabled: boolean }
export type DecisionResult = "INSIDE" | "OUTSIDE" | "UNKNOWN";
export interface ChildStatus {
  monitoring_enabled: boolean;
  decision: DecisionResult | null;
  decided_at: string | null;
  fix: Point | null;
  fix_recorded_at: string | null;
  fix_age_s: number | null;
  stale: boolean;
  reason: "STALE_FIX" | "GPS_UNAVAILABLE" | "INVALID_FIX" | "NO_MAJORITY" | "NO_AREA" | "MONITORING_OFF" | null;
}
export type AlertType = "OUT_OF_AREA" | "SIGNAL_LOST" | "MONITORING_FAULT";
export type AlertStatus = "PENDING" | "DELIVERED" | "ACKED" | "CANCELLED";
export interface Alert {
  id: string;
  child_id: string;
  type: AlertType;
  status: AlertStatus;
  created_at: string;
  delivered_at: string | null;
  acked_at: string | null;
}
export interface Health { status: "ok" | "error"; db: "ok" | "down" }
