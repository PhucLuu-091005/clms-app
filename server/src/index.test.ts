import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, createPool } from "./index.js";
import { testDatabaseUrl } from "./db/test-db.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function getHealth(databaseUrl: string) {
  const pool = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 1000 });
  // Bound to 127.0.0.1, not "::": on macOS another process can hold 127.0.0.1 on the same port and answer instead.
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = createApp(pool, "test-secret-test-secret-test-secret-0123").listen(0, "127.0.0.1", () => resolve(s));
  });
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

describe.skipIf(!testDatabaseUrl)("createPool", () => {
  it("D9-4: names its connections after its server, so it frees only its own sync waits", async () => {
    const pool = createPool(testDatabaseUrl!, "clms-api-server-2");
    closers.push(() => pool.end());
    expect((await pool.query("SELECT current_setting('application_name') AS app")).rows[0].app).toBe("clms-api-server-2");
  });
});

describe("process lifecycle", () => {
  it("exits 0 on SIGTERM", async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./index.ts", import.meta.url))], {
      env: {
        ...process.env,
        DATABASE_URL: "postgres://x:x@127.0.0.1:1/x",
        PORT: "0",
        JWT_SECRET: "test-secret-test-secret-test-secret-0123",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    child.kill("SIGTERM");
    expect(await exited).toEqual({ code: 0, signal: null });
  });

  it.skipIf(!testDatabaseUrl)("a hung query rejects within the pool query timeout", async () => {
    const pool = createPool(testDatabaseUrl!);
    closers.push(() => pool.end());
    const started = Date.now();
    await expect(pool.query("SELECT pg_sleep(10)")).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(4000);
  });
});
