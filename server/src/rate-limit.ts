import type express from "express";
import type pg from "pg";
import { fail } from "./auth.ts";

// CM-54 §2, per fixed 1-minute window.
export const LIMITS = { ip: 120, acct: 60, login: 5 };
export type Limits = typeof LIMITS;

export function rateLimit(pool: pg.Pool, limit: number, key: (req: express.Request, res: express.Response) => string): express.RequestHandler {
  return async (req, res, next) => {
    let rows: Array<{ count: number; retry_after: number }>;
    try {
      ({ rows } = await pool.query(
        `INSERT INTO rate_limits AS r (key, window_start, count) VALUES ($1, date_trunc('minute', now()), 1)
         ON CONFLICT (key, window_start) DO UPDATE SET count = r.count + 1
         RETURNING count, ceil(extract(epoch FROM r.window_start + interval '1 minute' - now()))::int AS retry_after`,
        [key(req, res)],
      ));
    } catch (err) {
      // Fail open: the route then reaches the database itself and answers 503 if it is down.
      console.error("rate limit:", (err as Error).message);
      return next();
    }
    const { count, retry_after } = rows[0]!;
    if (count <= limit) return next();
    res.set("Retry-After", String(Math.max(1, retry_after)));
    fail(res, 429, "RATE_LIMITED", "Too many requests, try again later");
  };
}

export async function cleanupRateLimits(pool: pg.Pool): Promise<void> {
  await pool.query("DELETE FROM rate_limits WHERE window_start < now() - interval '2 minutes'");
}
