import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type pg from "pg";

// FT-9: the backoff stops growing at 5 s and the resend never stops while the alert is PENDING.
// One statement is one transaction, and Postgres sends NOTIFY only on commit, so claim and send are atomic.
const CLAIM_AND_SEND = `
  WITH due AS (
    SELECT id FROM alerts WHERE status = 'PENDING' AND next_attempt_at <= now()
    ORDER BY next_attempt_at LIMIT 50 FOR UPDATE SKIP LOCKED
  ), sent AS (
    UPDATE alerts a SET attempts = a.attempts + 1, next_attempt_at = now() + make_interval(secs => least(power(2, a.attempts), 5))
    FROM due WHERE a.id = due.id RETURNING a.id
  )
  SELECT pg_notify('alert_push', id::text) FROM sent`;

// FOR SHARE makes a concurrent stop wait, then re-reads stopped_at, so a stopped session gets no alert.
const RAISE_FAULT = `
  WITH open AS (
    SELECT id, child_id FROM monitoring_sessions
    WHERE stopped_at IS NULL AND ($1::uuid IS NULL OR child_id = $1::uuid) FOR SHARE
  )
  INSERT INTO alerts (child_id, session_id, type) SELECT child_id, id, 'MONITORING_FAULT' FROM open
  ON CONFLICT (session_id, type) WHERE closed_at IS NULL AND status <> 'CANCELLED' DO NOTHING
  RETURNING id`;

const MAX_BODY_BYTES = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createNotifier({ pool, notifierId }: { pool: pg.Pool; notifierId: string }) {
  return {
    async tick(): Promise<void> {
      await pool.query(
        "INSERT INTO heartbeats (component) VALUES ($1) ON CONFLICT (component) DO UPDATE SET beat_at = now()",
        [`notifier:${notifierId}`],
      );
      await pool.query(CLAIM_AND_SEND);
    },
  };
}

const digest = (s: string) => createHash("sha256").update(s).digest();

function parseFault(text: string): { reason: string; child_id: string | null } | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { reason, child_id, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (typeof reason !== "string" || reason.length < 1 || reason.length > 200) return null;
  if (child_id !== undefined && (typeof child_id !== "string" || !UUID.test(child_id))) return null;
  return { reason, child_id: child_id ?? null };
}

// Stops reading at the limit (null) and rejects when the caller drops the connection mid-body.
function readCapped(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) return void chunks.push(chunk);
      req.pause().removeAllListeners("data");
      resolve(null);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
    req.on("close", () => reject(new Error("request closed before its end")));
  });
}

// D4-8: the watchdog's way to raise MONITORING_FAULT. No host port; nginx does not proxy it.
export function createInternalServer({ pool, token, healthy }: { pool: pg.Pool; token: string; healthy: () => boolean }) {
  const expected = digest(token);
  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> {
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    // The body is left unread, so the connection closes instead of waiting for the rest of it.
    const refuse = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body), () => req.destroy());
    const path = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && path === "/health") return send(healthy() ? 200 : 503, { status: healthy() ? "ok" : "error" });
    if (req.method !== "POST" || path !== "/internal/monitoring-fault") return refuse(404, { error: "NOT_FOUND" });
    // Hashing first gives equal lengths, so timingSafeEqual leaks neither the token nor its length.
    if (!timingSafeEqual(digest(String(req.headers["x-internal-token"] ?? "")), expected)) {
      return refuse(401, { error: "UNAUTHORIZED" });
    }
    const text = await readCapped(req);
    if (text === null) return refuse(400, { error: "VALIDATION" });
    const fault = parseFault(text);
    if (!fault) return send(400, { error: "VALIDATION" });
    try {
      const { rowCount } = await pool.query(RAISE_FAULT, [fault.child_id]);
      console.warn(`watchdog monitoring fault (${rowCount} alerts): ${JSON.stringify(fault)}`);
      send(200, { created: rowCount });
    } catch (err) {
      console.error("monitoring fault insert failed:", err);
      send(503, { error: "DEGRADED" });
    }
  }
  // An async handler error (a caller gone mid-body) would otherwise be an unhandled rejection that ends the process.
  return http.createServer((req, res) =>
    void handle(req, res).catch((err) => {
      console.error("internal api:", err instanceof Error ? err.message : err);
      res.destroy();
    }),
  );
}
