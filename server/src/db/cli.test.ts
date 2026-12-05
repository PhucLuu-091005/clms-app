import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, testDatabaseUrl } from "./test-db.js";

// Runs the file the way `npm run db:*` does, so CI fails on a Node without built-in type stripping.
const CLI = fileURLToPath(new URL("./migrate.ts", import.meta.url));
const run = (command: string, url: string) =>
  promisify(execFile)(process.execPath, [CLI, command], { env: { ...process.env, DATABASE_URL: url } });

describe.skipIf(!testDatabaseUrl)("db CLI", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;

  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(() => db.drop());

  it("migrates, then seeds, through plain node", async () => {
    expect((await run("migrate", db.url)).stdout).toBe("applied: 001_init.sql, 002_rate_limits.sql, 003_rate_limits_unlogged.sql\n");
    expect((await run("migrate", db.url)).stdout).toBe("applied: none\n");
    await run("seed", db.url);
    const { rows } = await db.client.query("SELECT count(*)::int AS n FROM parents");
    expect(rows[0].n).toBe(2);
  });

  it("exits with code 2 and a usage line without DATABASE_URL", async () => {
    await expect(run("migrate", "")).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("usage:") });
  });
});
