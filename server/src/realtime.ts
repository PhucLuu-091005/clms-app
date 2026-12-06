import type pg from "pg";
import { Server } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents } from "../../shared/src/events.ts";
import { childRoom } from "../../shared/src/events.ts";
import { readSession } from "./auth.ts";
import { LIMITS, rateLimiter } from "./rate-limit.ts";

const parentRoom = (parentId: string): string => `parent:${parentId}`;

// The server alone picks a socket's rooms, from the session; no client event joins one (D17-4).
export function createRealtime(pool: pg.Pool, secret: string, origins: string[] = []) {
  const io = new Server<ClientToServerEvents, ServerToClientEvents>({
    serveClient: false,
    // Websocket only: a polling session would need sticky routing to one of the two servers (D7-8).
    transports: ["websocket"],
    // A client notices a hung server after pingInterval + pingTimeout (4 s) and reconnects through nginx (CM-69 AC3).
    pingInterval: 2000,
    pingTimeout: 2000,
    cors: { origin: origins, credentials: true },
    // Refused before engine.io allocates a sid. A browser always sends Origin on a websocket; a missing one is not a browser.
    allowRequest: (req, callback) => {
      const origin = req.headers.origin;
      callback(null, (!origin || origins.includes(origin)) && readSession(req.headers.cookie, secret) !== undefined);
    },
  });
  const limiter = rateLimiter(pool);
  io.use(async (socket, next) => {
    const session = readSession(socket.handshake.headers.cookie, secret);
    if (!session) return next(new Error("UNAUTHORIZED"));
    const { parentId, exp } = session;
    // A handshake bypasses the Express limiter and costs a query below (B7 review), so it gets its own count per account.
    if (await limiter.retryAfter(LIMITS.acct, `sock:${parentId}`)) return next(new Error("RATE_LIMITED"));
    try {
      // The parent room comes first: a child added during the SELECT then still reaches this socket through joinChild.
      await socket.join(parentRoom(parentId));
      const { rows } = await pool.query("SELECT id FROM children WHERE parent_id = $1", [parentId]);
      await socket.join(rows.map((c) => childRoom(c.id)));
      // The handshake checks the token once, so the session end must close the socket.
      const timer = setTimeout(() => socket.disconnect(true), Math.max(0, exp * 1000 - Date.now()));
      socket.on("disconnect", () => clearTimeout(timer));
      next();
    } catch {
      next(new Error("UNAVAILABLE"));
    }
  });
  const emitLocal = <E extends keyof ServerToClientEvents>(childId: string, event: E, ...args: Parameters<ServerToClientEvents[E]>): void => {
    io.to(childRoom(childId)).emit(event, ...args);
  };
  const joinLocal = (parentId: string, childId: string): void => io.in(parentRoom(parentId)).socketsJoin(childRoom(childId));
  // D7-9: every server LISTENs on 'realtime' (alert-push.ts) and acts on its own sockets, so a request on one server
  // reaches the sockets of the other. Never rejects: the change is committed, and a client reloads on reconnect.
  const notify = async (message: object): Promise<void> => {
    try {
      await pool.query("SELECT pg_notify('realtime', $1)", [JSON.stringify(message)]);
    } catch (err) {
      console.error("realtime notify:", (err as Error).message);
    }
  };
  return {
    io,
    emitLocal,
    emitToChild<E extends keyof ServerToClientEvents>(childId: string, event: E, ...args: Parameters<ServerToClientEvents[E]>): Promise<void> {
      return notify({ childId, event, args });
    },
    // Local first, so this server's sockets do not depend on the LISTEN connection; a second join is a no-op.
    async joinChild(parentId: string, childId: string): Promise<void> {
      joinLocal(parentId, childId);
      await notify({ join: { parentId, childId } });
    },
    receive(payload: string): void {
      const message = JSON.parse(payload);
      if (message.join) return joinLocal(message.join.parentId, message.join.childId);
      emitLocal(message.childId, message.event, ...(message.args as [never]));
    },
  };
}

export type Realtime = ReturnType<typeof createRealtime>;
