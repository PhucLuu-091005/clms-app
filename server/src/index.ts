import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";
// Node runs this file directly (type stripping), so relative imports need the .ts extension.
import { fail, privateAuthRoutes, publicAuthRoutes, requireAuth } from "./auth.ts";

export function createApp(pool: pg.Pool, jwtSecret: string): express.Express {
  const app = express();
  app.get("/health", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", db: "ok" });
    } catch {
      res.status(503).json({ status: "error", db: "down" });
    }
  });
  app.use(express.json());
  app.use(publicAuthRoutes(pool, jwtSecret));
  // Deny by default: every route mounted below this line needs a session.
  app.use(requireAuth(jwtSecret));
  app.use(privateAuthRoutes(pool));
  // Express treats a handler as an error handler only when it declares 4 parameters.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use(((err, _req, res, _next) => {
    if (err.type === "entity.parse.failed") return fail(res, 400, "VALIDATION", "body is not valid JSON");
    console.error(err);
    fail(res, 503, "DEGRADED", "The service cannot answer now. Nothing changed.");
  }) as express.ErrorRequestHandler);
  return app;
}

// query_timeout covers a hung DB; connectionTimeoutMillis alone covers only connect and pool wait.
export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, connectionTimeoutMillis: 2000, query_timeout: 2000 });
}

export function startServer(pool: pg.Pool, port: number, jwtSecret: string): Promise<import("node:http").Server> {
  return new Promise((resolve) => {
    const server = createApp(pool, jwtSecret).listen(port, () => resolve(server));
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
  const server = await startServer(pool, port, jwtSecret);
  // PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
  process.on("SIGTERM", () => server.close(() => void pool.end()));
  console.log(`server listening on ${port}`);
}
