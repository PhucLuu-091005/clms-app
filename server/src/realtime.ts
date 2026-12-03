import type pg from "pg";
import { Server } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents } from "../../shared/src/events.ts";
import { childRoom } from "../../shared/src/events.ts";
import { sessionParentId } from "./auth.ts";

const parentRoom = (parentId: string): string => `parent:${parentId}`;

// The server alone picks a socket's rooms, from the session; no client event joins one (D17-4).
export function createRealtime(pool: pg.Pool, secret: string) {
  const io = new Server<ClientToServerEvents, ServerToClientEvents>();
  io.use(async (socket, next) => {
    const parentId = sessionParentId(socket.handshake.headers.cookie, secret);
    if (!parentId) return next(new Error("UNAUTHORIZED"));
    try {
      const { rows } = await pool.query("SELECT id FROM children WHERE parent_id = $1", [parentId]);
      await socket.join([parentRoom(parentId), ...rows.map((c) => childRoom(c.id))]);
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
