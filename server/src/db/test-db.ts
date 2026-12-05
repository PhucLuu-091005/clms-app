import { randomUUID } from "node:crypto";
import pg from "pg";

export const testDatabaseUrl = process.env.TEST_DATABASE_URL;

// For test files that log in or call more often than CM-54 allows in one minute; rate-limit.test.ts covers the limits.
export const NO_LIMITS = { ip: Infinity, acct: Infinity, login: Infinity };

// Each test file gets its own database so files can run in parallel and in any order.
export async function freshDatabase(): Promise<{ client: pg.Client; url: string; drop: () => Promise<void> }> {
  const name = `clms_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: testDatabaseUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(testDatabaseUrl!);
  url.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  return {
    client,
    url: url.href,
    drop: async () => {
      await client.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}
