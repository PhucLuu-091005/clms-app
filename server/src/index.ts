import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";

export const packageName = "@clms/server";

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
  const pool = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 2000 });
  // An idle client lost on a DB restart emits 'error'; unhandled, it would kill the process.
  pool.on("error", (err) => console.error("pg pool error:", err.message));
  const port = Number(process.env.PORT ?? 3000);
  await startServer(pool, port);
  console.log(`server listening on ${port}`);
}
