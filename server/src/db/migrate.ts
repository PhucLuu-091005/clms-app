import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const DB_DIR = fileURLToPath(new URL("../../db/", import.meta.url));
// Any fixed number works; it only has to be the same for every runner.
const MIGRATION_LOCK = 3065_12;

async function inTransaction(client: pg.ClientBase, work: () => Promise<void>): Promise<void> {
  await client.query("BEGIN");
  try {
    await work();
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

export async function migrate(client: pg.ClientBase, dir = join(DB_DIR, "migrations")): Promise<string[]> {
  // Two server replicas may start at once (CM-69); the lock makes the second one wait and find nothing to do.
  await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
  try {
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const applied: string[] = [];
    for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
      const done = await client.query("SELECT 1 FROM schema_migrations WHERE version = $1", [file]);
      if (done.rowCount) continue;
      const sql = await readFile(join(dir, file), "utf8");
      await inTransaction(client, async () => {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
      });
      applied.push(file);
    }
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]);
  }
}

export async function seed(client: pg.ClientBase): Promise<void> {
  const sql = await readFile(join(DB_DIR, "seed.sql"), "utf8");
  await inTransaction(client, async () => {
    await client.query(sql);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  const url = process.env.DATABASE_URL;
  if (!url || (command !== "migrate" && command !== "seed")) {
    console.error("usage: DATABASE_URL=postgres://... node src/db/migrate.ts migrate|seed");
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (command === "migrate") console.log(`applied: ${(await migrate(client)).join(", ") || "none"}`);
    else await seed(client);
  } finally {
    await client.end();
  }
}
