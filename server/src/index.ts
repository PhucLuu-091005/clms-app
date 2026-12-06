import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import express from "express";
import helmet from "helmet";
import pg from "pg";
// Node runs this file directly (type stripping), so relative imports need the .ts extension.
import { startSyncRelease } from "../../worker/src/sync-release.ts";
import { startAlertPush } from "./alert-push.ts";
import { fail, privateAuthRoutes, publicAuthRoutes, requireAuth } from "./auth.ts";
import { childRoutes } from "./children.ts";
import { cleanupRateLimits, LIMITS, rateLimiter, type Limits } from "./rate-limit.ts";
import { createRealtime, type Realtime } from "./realtime.ts";

interface AppOptions {
  corsOrigins?: string[];
  limits?: Limits;
}

// D7-7: the page of one entry point calls the other entry point after a failover, so only those origins get CORS headers.
function cors(origins: string[]): express.RequestHandler {
  return (req, res, next) => {
    res.vary("Origin");
    const origin = req.headers.origin;
    if (!origin || !origins.includes(origin)) return next();
    res.set({ "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true" });
    if (req.method !== "OPTIONS") return next();
    res.set({ "Access-Control-Allow-Methods": "GET, POST, PUT", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600" });
    res.status(204).end();
  };
}

export function createApp(
  pool: pg.Pool,
  jwtSecret: string,
  realtime: Realtime = createRealtime(pool, jwtSecret),
  { corsOrigins = [], limits = LIMITS }: AppOptions = {},
): express.Express {
  const app = express();
  // One proxy (nginx) sits in front; req.ip must be the client address for the audit log.
  app.set("trust proxy", 1);
  // HSTS on localhost would force HTTPS on every other localhost port of the browser (D7-2).
  app.use(helmet({ hsts: false }), cors(corsOrigins));
  app.get("/health", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", db: "ok" });
    } catch {
      res.status(503).json({ status: "error", db: "down" });
    }
  });
  // Below /health, which the compose healthchecks call every few seconds.
  const rateLimit = rateLimiter(pool);
  app.use(rateLimit(limits.ip, (req) => `ip:${req.ip}`));
  app.post("/auth/login", rateLimit(limits.login, (req) => `login:${req.ip}`));
  app.use(publicAuthRoutes(pool, jwtSecret));
  // Deny by default: every route mounted below this line needs a session.
  // The body is parsed only after the session check, so an anonymous caller gets 401 and costs no parsing.
  app.use(requireAuth(jwtSecret), rateLimit(limits.acct, (_req, res) => `acct:${res.locals.parentId}`), express.json());
  app.use(privateAuthRoutes(pool));
  app.use(childRoutes(pool, realtime));
  app.use((_req, res) => fail(res, 404, "NOT_FOUND", "No such route"));
  // Express treats a handler as an error handler only when it declares 4 parameters.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use(((err, req, res, _next) => {
    if (err.type && err.status < 500) return fail(res, 400, "VALIDATION", err.message);
    if (dbUnavailable(err)) {
      if (req.method !== "GET" && unconfirmed(err)) {
        return fail(res, 503, "DEGRADED", "The database did not confirm the change. Reload to see the current state.");
      }
      return fail(res, 503, "DEGRADED", "The database is unavailable. Nothing changed.");
    }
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

// D8-4: the database got the statement but did not answer, so a COMMIT may have landed on the primary
// (a sync wait with no replica, or a failover in the middle of it). The other errors come before any change.
function unconfirmed(err: { code?: unknown; message?: unknown }): boolean {
  return /^57P0[12]$/.test(String(err.code ?? "")) || /Query read timeout|Connection terminated unexpectedly/.test(String(err.message ?? ""));
}

// query_timeout covers a hung DB; connectionTimeoutMillis alone covers only connect and pool wait.
// The server's own release loop frees a commit of this name that still waits for a lost replica after the 503 (D8-5, D9-4).
export function createPool(connectionString: string, applicationName = "clms-api"): pg.Pool {
  return new pg.Pool({ connectionString, application_name: applicationName, connectionTimeoutMillis: 2000, query_timeout: 2000 });
}

export function startServer(
  pool: pg.Pool,
  port: number,
  jwtSecret: string,
  realtime: Realtime = createRealtime(pool, jwtSecret),
  options: AppOptions = {},
): Promise<import("node:http").Server> {
  return new Promise((resolve) => {
    const server = createApp(pool, jwtSecret, realtime, options).listen(port, () => resolve(server));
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
  const corsOrigins = (process.env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  const applicationName = `clms-api-${process.env.SERVER_ID ?? hostname()}`;
  const pool = createPool(databaseUrl, applicationName);
  // An idle client lost on a DB restart emits 'error'; unhandled, it would kill the process.
  pool.on("error", (err) => console.error("pg pool error:", err.message));
  const syncRelease = startSyncRelease(pool, applicationName);
  const port = Number(process.env.PORT ?? 3000);
  const realtime = createRealtime(pool, jwtSecret, corsOrigins);
  await startServer(pool, port, jwtSecret, realtime, { corsOrigins });
  const alertPush = startAlertPush(databaseUrl, pool, realtime);
  const cleanup = setInterval(() => cleanupRateLimits(pool).catch((err) => console.error("rate limit cleanup:", err.message)), 60_000);
  // PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
  // io.close() also closes the HTTP server and drops open sockets, which server.close() alone would wait for.
  process.on("SIGTERM", () => {
    clearInterval(cleanup);
    void Promise.all([alertPush.close(), syncRelease.stop()]).then(() => realtime.io.close(() => void pool.end()));
  });
  console.log(`server listening on ${port}`);
}
