import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";

const url = process.env.TEST_DATABASE_URL;
const restore = fileURLToPath(new URL("db-restore.sh", import.meta.url));

// The scripts reach Postgres only through `docker compose run --rm -T pgtools`; this stand-in runs the same
// client tools in postgres:16 against the test server instead of the compose stack.
function shim(dir) {
  const docker = execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim();
  const file = join(dir, "docker");
  writeFileSync(
    file,
    `#!/bin/sh
[ "$1 $2 $3 $4 $5" = "compose run --rm -T pgtools" ] || { echo "unexpected docker call: $*" >&2; exit 99; }
shift 5
exec "${docker}" run --rm -i --add-host=host.docker.internal:host-gateway -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD postgres:16 "$@"
`,
  );
  chmodSync(file, 0o755);
}

test("db-restore.sh", { skip: !url && "TEST_DATABASE_URL is not set" }, async (t) => {
  const u = new URL(url);
  const dir = mkdtempSync(join(tmpdir(), "clms-db-scripts-"));
  shim(dir);
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    PGHOST: ["localhost", "127.0.0.1"].includes(u.hostname) ? "host.docker.internal" : u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
  };
  const run = (...args) => spawnSync("sh", [restore, ...args], { env, encoding: "utf8" });
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const source = `clms_restore_src_${suffix}`;
  const target = `clms_restore_dst_${suffix}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const on = (db) => {
    const c = new URL(url);
    c.pathname = `/${db}`;
    return new pg.Client({ connectionString: c.href });
  };
  t.after(async () => {
    for (const db of [source, target]) await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.end();
    rmSync(dir, { recursive: true, force: true });
  });

  await admin.query(`CREATE DATABASE ${source}`);
  const src = on(source);
  await src.connect();
  await src.query("CREATE TABLE kids (id int PRIMARY KEY); INSERT INTO kids SELECT generate_series(1, 7)");
  await src.query("CREATE UNLOGGED TABLE hits (k text PRIMARY KEY); INSERT INTO hits VALUES ('a'), ('b')");
  await src.end();
  const dump = join(dir, "source.dump");
  const dumped = spawnSync("docker", ["compose", "run", "--rm", "-T", "pgtools", "pg_dump", "-Fc", "-d", source], { env, maxBuffer: 1 << 24 });
  assert.equal(dumped.status, 0, String(dumped.stderr));
  writeFileSync(dump, dumped.stdout);

  await t.test("creates the missing database, restores and prints the row count per table", () => {
    const res = run(dump, target);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^hits 2$/m);
    assert.match(res.stdout, /^kids 7$/m);
  });

  await t.test("refuses a database that already holds a table and leaves it unchanged", async () => {
    const res = run(dump, source);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /refused/);
    const c = on(source);
    await c.connect();
    assert.equal((await c.query("SELECT count(*)::int AS n FROM kids")).rows[0].n, 7);
    await c.end();
  });

  await t.test("rejects a database name that is not a plain identifier, and a missing file", () => {
    assert.equal(run(dump, "x; DROP DATABASE clms").status, 2);
    assert.equal(run(dump, "Clms").status, 2);
    assert.equal(run(join(dir, "missing.dump"), target).status, 2);
  });
});
