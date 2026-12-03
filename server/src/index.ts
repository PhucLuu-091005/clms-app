import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";
// Node runs this file directly (type stripping), so relative imports need the .ts extension.
import { startAlertPush } from "./alert-push.ts";
import { fail, privateAuthRoutes, publicAuthRoutes, requireAuth } from "./auth.ts";
import { childRoutes } from "./children.ts";
import { createRealtime, type Realtime } from "./realtime.ts";

export function createApp(pool: pg.Pool, jwtSecret: string, realtime: Realtime = createRealtime(pool, jwtSecret)): express.Express {
  const app = express();
  // One proxy (nginx) sits in front; req.ip must be the client address for the audit log.
  app.set("trust proxy", 1);
  app.get("/health", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", db: "ok" });
    } catch {
      res.status(503).json({ status: "error", db: "down" });
    }
  });
  app.use(publicAuthRoutes(pool, jwtSecret));
  // Deny by default: every route mounted below this line needs a session.
  // The body is parsed only after the session check, so an anonymous caller gets 401 and costs no parsing.
  app.use(requireAuth(jwtSecret), express.json());
  app.use(privateAuthRoutes(pool));
  app.use(childRoutes(pool, realtime));
  app.use((_req, res) => fail(res, 404, "NOT_FOUND", "No such route"));
  // Express treats a handler as an error handler only when it declares 4 parameters.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use(((err, _req, res, _next) => {
    if (err.type && err.status < 500) return fail(res, 400, "VALIDATION", err.message);
    if (dbUnavailable(err)) return fail(res, 503, "DEGRADED", "The database is unavailable. Nothing changed.");
    console.error(err);
    fail(res, 500, "INTERNAL", "Internal error");
  }) as express.ErrorRequestHandler);
  return app;
}

// pg reports a lost or slow database as a socket error, SQLSTATE class 08 or 57P0x, read-only 25006
// (a replica after failover), or a plain timeout Error without a code.
function dbUnavailable(err: { code?: unknown; message?: unknown }): boolean {
  return (
    /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|08|57P0|25006)/.test(String(err.code ?? "")) ||
    /timeout|Connection terminated/i.test(String(err.message ?? ""))
  );
}

// query_timeout covers a hung DB; connectionTimeoutMillis alone covers only connect and pool wait.
export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, connectionTimeoutMillis: 2000, query_timeout: 2000 });
}

export function startServer(
  pool: pg.Pool,
  port: number,
  jwtSecret: string,
  realtime: Realtime = createRealtime(pool, jwtSecret),
): Promise<import("node:http").Server> {
  return new Promise((resolve) => {
    const server = createApp(pool, jwtSecret, realtime).listen(port, () => resolve(server));
    realtime.io.attach(server);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is required");
    process.exit(2);
  }
  const jwtSecret = process.env.JWT_SECRET ?? "";
  // A short HS256 secret can be brute-forced offline from any issued token (DP-5).
  if (jwtSecret.length < 32) {
    console.error("JWT_SECRET is required and must be at least 32 characters");
    process.exit(2);
  }
  const pool = createPool(databaseUrl);
  // An idle client lost on a DB restart emits 'error'; unhandled, it would kill the process.
  pool.on("error", (err) => console.error("pg pool error:", err.message));
  const port = Number(process.env.PORT ?? 3000);
  const realtime = createRealtime(pool, jwtSecret);
  await startServer(pool, port, jwtSecret, realtime);
  const alertPush = startAlertPush(databaseUrl, pool, realtime);
  // PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
  // io.close() also closes the HTTP server and drops open sockets, which server.close() alone would wait for.
  process.on("SIGTERM", () => void alertPush.close().then(() => realtime.io.close(() => void pool.end())));
  console.log(`server listening on ${port}`);
}
