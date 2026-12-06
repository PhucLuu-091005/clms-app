import type express from "express";
import type pg from "pg";
import { fail } from "./auth.ts";

// CM-54 §2, per fixed 1-minute window.
export const LIMITS = { ip: 120, acct: 60, login: 5 };
export type Limits = typeof LIMITS;

// B7-R3: with a hung database, 1 s here plus the route's 2 s stay below nginx's 4 s read timeout.
// 300 ms timed out under load (a cold pool connect), which turned the limiter off for 5 s.
const QUERY_TIMEOUT_MS = 1000;
const SKIP_MS = 5000;

// One limiter per app: after an error all its keys skip the database for SKIP_MS (fail open, logged once).
export function rateLimiter(pool: pg.Pool) {
  let skipUntil = 0;
  // Seconds to wait when `key` is over `limit` in the current minute, else 0.
  async function retryAfter(limit: number, key: string): Promise<number> {
    if (Date.now() < skipUntil) return 0;
    let rows: Array<{ count: number; retry_after: number }>;
    const query = pool.query({
      text: `INSERT INTO rate_limits AS r (key, window_start, count) VALUES ($1, date_trunc('minute', now()), 1)
             ON CONFLICT (key, window_start) DO UPDATE SET count = r.count + 1
             RETURNING count, ceil(extract(epoch FROM r.window_start + interval '1 minute' - now()))::int AS retry_after`,
      values: [key],
      query_timeout: QUERY_TIMEOUT_MS,
    } as pg.QueryConfig);
    // query_timeout does not cover the wait for a connection (up to the pool's 2 s), so the race bounds both.
    query.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("rate limit query timed out")), QUERY_TIMEOUT_MS);
    });
    try {
      ({ rows } = await Promise.race([query, timeout]));
    } catch (err) {
      // Fail open: the route then reaches the database itself and answers 503 if it is down.
      if (Date.now() >= skipUntil) console.error("rate limit:", (err as Error).message);
      skipUntil = Date.now() + SKIP_MS;
      return 0;
    } finally {
      clearTimeout(timer);
    }
    const { count, retry_after } = rows[0]!;
    return count <= limit ? 0 : Math.max(1, retry_after);
  }
  const middleware =
    (limit: number, key: (req: express.Request, res: express.Response) => string): express.RequestHandler =>
    async (req, res, next) => {
      const wait = await retryAfter(limit, key(req, res));
      if (!wait) return next();
      res.set("Retry-After", String(wait));
      fail(res, 429, "RATE_LIMITED", "Too many requests, try again later");
    };
  return Object.assign(middleware, { retryAfter });
}

export async function cleanupRateLimits(pool: pg.Pool): Promise<void> {
  await pool.query("DELETE FROM rate_limits WHERE window_start < now() - interval '2 minutes'");
}
