import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { startServer } from "./index.js";
import { testDatabaseUrl } from "./db/test-db.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function getHealth(databaseUrl: string) {
  const pool = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 1000 });
  const server = await startServer(pool, 0);
  closers.push(async () => {
    server.close();
    await pool.end();
  });
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  return { status: res.status, body: await res.json() };
}

describe("GET /health", () => {
  it.skipIf(!testDatabaseUrl)("returns 200 when the database answers", async () => {
    expect(await getHealth(testDatabaseUrl!)).toEqual({ status: 200, body: { status: "ok", db: "ok" } });
  });

  it("returns 503 when the database is unreachable", async () => {
    expect(await getHealth("postgres://x:x@127.0.0.1:1/x")).toEqual({
      status: 503,
      body: { status: "error", db: "down" },
    });
  });
});
