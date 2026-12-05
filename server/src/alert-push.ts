import pg from "pg";
import type { Alert } from "../../shared/src/api.ts";
import { childRoom } from "../../shared/src/events.ts";
import type { Realtime } from "./realtime.ts";
import { loadStatus } from "./status.ts";

export const COLUMNS = "id, child_id, type, status, created_at, delivered_at, acked_at";

// D4-7: the notifier's pg_notify reaches every server, and each one pushes to its own sockets.
// A NOTIFY lost while the listener is down is harmless: the notifier resends until DELIVERED.
export function startAlertPush(connectionString: string, pool: pg.Pool, realtime: Realtime, retryMs = 1000) {
  let client: pg.Client | undefined;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const log = (err: unknown) => console.error("alert push:", err);

  async function delivered(id: string): Promise<void> {
    const { rows } = await pool.query<Alert>(
      `UPDATE alerts SET status = 'DELIVERED', delivered_at = now() WHERE id = $1 AND status = 'PENDING' RETURNING ${COLUMNS}`,
      [id],
    );
    if (rows[0]) await realtime.emitToChild(rows[0].child_id, "alert:updated", rows[0]);
  }

  async function push(id: string): Promise<void> {
    const { rows } = await pool.query<Alert>(`SELECT ${COLUMNS} FROM alerts WHERE id = $1 AND status = 'PENDING'`, [id]);
    const alert = rows[0];
    if (!alert) return;
    // Per socket, so the first tab that shows the alert acknowledges it without waiting for the others.
    for (const socketId of realtime.io.sockets.adapter.rooms.get(childRoom(alert.child_id)) ?? []) {
      realtime.io.sockets.sockets.get(socketId)?.emit("alert:new", alert, () => void delivered(id).catch(log));
    }
  }

  // D6-1: the worker notifies after each committed decision; the client reloads on every reconnect, so a lost NOTIFY heals.
  async function status(childId: string): Promise<void> {
    realtime.emitLocal(childId, "child:status", { ...(await loadStatus(pool, childId)), child_id: childId });
  }

  function listen(): void {
    // D8-7: a connect to a dead primary fails fast, and keepalive notices a LISTEN connection that a failover dropped.
    const c = new pg.Client({ connectionString, connectionTimeoutMillis: 2000, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
    client = c;
    let lost = false;
    const reconnect = (err?: unknown) => {
      if (lost) return;
      lost = true;
      if (err) log(err);
      void c.end().catch(() => {});
      if (!closed) timer = setTimeout(listen, retryMs);
    };
    c.on("error", reconnect);
    c.on("end", () => reconnect());
    const handlers: Record<string, (payload: string) => Promise<void>> = { alert_push: push, child_status: status, realtime: async (p) => realtime.receive(p) };
    c.on("notification", (n) => void handlers[n.channel]!(n.payload ?? "").catch(log));
    c.connect()
      .then(() => c.query("LISTEN alert_push; LISTEN child_status; LISTEN realtime"))
      .catch(reconnect);
  }

  listen();
  return {
    async close(): Promise<void> {
      closed = true;
      clearTimeout(timer);
      await client?.end().catch(() => {});
    },
  };
}
