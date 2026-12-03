import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";

export function createApp(pool: pg.Pool): express.Express {
  const app = express();
  app.get("/health", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", db: "ok" });
    } catch {
      res.status(503).json({ status: "error", db: "down" });
    }
  });
  return app;
}

// query_timeout covers a hung DB; connectionTimeoutMillis alone covers only connect and pool wait.
export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, connectionTimeoutMillis: 2000, query_timeout: 2000 });
}

export function startServer(pool: pg.Pool, port: number): Promise<import("node:http").Server> {
  return new Promise((resolve) => {
    const server = createApp(pool).listen(port, () => resolve(server));
  });
}

// Node runs this file directly (type stripping), so relative .js imports cannot resolve here.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is required");
    process.exit(2);
  }
  const pool = createPool(databaseUrl);
  // An idle client lost on a DB restart emits 'error'; unhandled, it would kill the process.
  pool.on("error", (err) => console.error("pg pool error:", err.message));
  const port = Number(process.env.PORT ?? 3000);
  const server = await startServer(pool, port);
  // PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
  process.on("SIGTERM", () => server.close(() => void pool.end()));
  console.log(`server listening on ${port}`);
}
