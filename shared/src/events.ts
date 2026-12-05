import type { Alert, ChildStatus, MonitoringState } from "./api.js";

// The server joins a socket only to the rooms of its parent's children (CM-17).
export const childRoom = (childId: string): string => `child:${childId}`;

export type ChildEvent<T> = T & { child_id: string };

export interface ServerToClientEvents {
  "child:status": (payload: ChildEvent<ChildStatus>) => void;
  // The client calls delivered() once it shows the alert. The server then sets DELIVERED and
  // delivered_at, and stops the resend (CM-67).
  "alert:new": (payload: Alert, delivered: () => void) => void;
  "alert:updated": (payload: Alert) => void;
  "monitoring:changed": (payload: ChildEvent<MonitoringState>) => void;
}

// The client sends no event: the ack goes over REST only, behind one ownership check (D6-5).
export type ClientToServerEvents = Record<string, never>;
