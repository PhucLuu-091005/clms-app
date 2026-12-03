import type { Alert, ChildStatus, ApiError, MonitoringState } from "./api.js";

// The server joins a socket only to the rooms of its parent's children (CM-17).
export const childRoom = (childId: string): string => `child:${childId}`;

export type ChildEvent<T> = T & { child_id: string };

export type AckResult = { ok: true; alert: Alert } | { ok: false; error: ApiError };

export interface ServerToClientEvents {
  "child:status": (payload: ChildEvent<ChildStatus>) => void;
  // The client calls delivered() once it shows the alert. The server then sets DELIVERED and
  // delivered_at, and stops the resend (CM-67).
  "alert:new": (payload: Alert, delivered: () => void) => void;
  "alert:updated": (payload: Alert) => void;
  "monitoring:changed": (payload: ChildEvent<MonitoringState>) => void;
}

export interface ClientToServerEvents {
  "alert:ack": (alertId: string, callback: (result: AckResult) => void) => void;
}
