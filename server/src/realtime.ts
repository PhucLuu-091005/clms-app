import type pg from "pg";
import { Server } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents } from "../../shared/src/events.ts";
import { childRoom } from "../../shared/src/events.ts";
import { readSession } from "./auth.ts";

const parentRoom = (parentId: string): string => `parent:${parentId}`;

// The server alone picks a socket's rooms, from the session; no client event joins one (D17-4).
export function createRealtime(pool: pg.Pool, secret: string) {
  const io = new Server<ClientToServerEvents, ServerToClientEvents>({ serveClient: false });
  io.use(async (socket, next) => {
    const session = readSession(socket.handshake.headers.cookie, secret);
    if (!session) return next(new Error("UNAUTHORIZED"));
    const { parentId, exp } = session;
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
  return {
    io,
    emitToChild<E extends keyof ServerToClientEvents>(childId: string, event: E, ...args: Parameters<ServerToClientEvents[E]>): void {
      io.to(childRoom(childId)).emit(event, ...args);
    },
    joinChild(parentId: string, childId: string): void {
      io.in(parentRoom(parentId)).socketsJoin(childRoom(childId));
    },
  };
}

export type Realtime = ReturnType<typeof createRealtime>;
