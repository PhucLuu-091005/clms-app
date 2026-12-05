import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";

const url = process.env.TEST_DATABASE_URL;
const script = (name) => fileURLToPath(new URL(name, import.meta.url));
const restore = script("db-restore.sh");
const root = fileURLToPath(new URL("../", import.meta.url));

const docker = () => execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim();
const clientArgs = ["run", "--rm", "-i", "--add-host=host.docker.internal:host-gateway", "-e", "PGHOST", "-e", "PGPORT", "-e", "PGUSER", "-e", "PGPASSWORD", "postgres:16"];

// The scripts reach Postgres only through `docker compose run --rm -T --no-deps pgtools`; this stand-in runs the same
// client tools in postgres:16 against the test server instead of the compose stack. Like a fresh stack, it prints
// build output on stdout for `build` and for a first `run` that no build came before (B8 QA: it ended up in $open).
function shim(dir) {
  const file = join(dir, "docker");
  writeFileSync(
    file,
    `#!/bin/sh
case "$*" in
  "compose build -q pgtools") echo "#1 [internal] load build definition from Dockerfile"; touch "${dir}/built"; exit 0 ;;
  "compose run --rm -T --no-deps pgtools "*) ;;
  *) echo "unexpected docker call: $*" >&2; exit 99 ;;
esac
[ -f "${dir}/built" ] || { echo "#1 [internal] load build definition from Dockerfile"; touch "${dir}/built"; }
shift 6
exec "${docker()}" ${clientArgs.join(" ")} "$@"
`,
  );
  chmodSync(file, 0o755);
}

function shimEnv(dir) {
  const u = new URL(url ?? "postgres://x:x@localhost:1/x");
  return {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    PGHOST: ["localhost", "127.0.0.1"].includes(u.hostname) ? "host.docker.internal" : u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
  };
}

test("db-restore.sh", { skip: !url && "TEST_DATABASE_URL is not set" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "clms-db-scripts-"));
  shim(dir);
  const env = shimEnv(dir);
  const run = (...args) => spawnSync("sh", [restore, ...args], { env, encoding: "utf8" });
  const exists = async (db) => (await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [db])).rowCount === 1;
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
    for (const db of [source, target, `${target}_rel`, `${target}_bad`]) await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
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
  const dumped = spawnSync(docker(), [...clientArgs, "pg_dump", "-Fc", "-d", source], { env, maxBuffer: 1 << 24 });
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

  await t.test("finds a relative file from the caller's directory", () => {
    const res = spawnSync("sh", [restore, basename(dump), `${target}_rel`], { env, encoding: "utf8", cwd: dirname(dump) });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^kids 7$/m);
  });

  await t.test("drops the database it created when the restore fails", async () => {
    const bad = join(dir, "not-a-dump.dump");
    writeFileSync(bad, "not a dump");
    const res = run(bad, `${target}_bad`);
    assert.notEqual(res.status, 0);
    assert.equal(await exists(`${target}_bad`), false);
  });

  await t.test("rejects a database name that is not a plain identifier, and a missing file", () => {
    assert.equal(run(dump, "x; DROP DATABASE clms").status, 2);
    assert.equal(run(dump, "Clms").status, 2);
    assert.equal(run(join(dir, "missing.dump"), target).status, 2);
  });
});

// db-backup.sh dumps the database named clms, so it runs only where the test server has none (CI, a fresh container).
test("db-backup.sh writes a restorable custom-format dump into backups/", { skip: !url && "TEST_DATABASE_URL is not set" }, async (t) => {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  if ((await admin.query("SELECT 1 FROM pg_database WHERE datname = 'clms'")).rowCount) {
    await admin.end();
    return t.skip("the test server already has a clms database");
  }
  const dir = mkdtempSync(join(tmpdir(), "clms-db-scripts-"));
  shim(dir);
  const env = shimEnv(dir);
  const target = `clms_backup_dst_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let file;
  t.after(async () => {
    for (const db of ["clms", target]) await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.end();
    if (file) rmSync(join(root, file), { force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  await admin.query("CREATE DATABASE clms");
  const u = new URL(url);
  u.pathname = "/clms";
  const c = new pg.Client({ connectionString: u.href });
  await c.connect();
  await c.query("CREATE TABLE kids (id int PRIMARY KEY); INSERT INTO kids SELECT generate_series(1, 4)");
  await c.end();

  const res = spawnSync("sh", [script("db-backup.sh")], { env, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  file = res.stdout.trim();
  assert.match(file, /^backups\/clms-\d{8}T\d{6}Z\.dump$/);
  assert.equal(readFileSync(join(root, file)).subarray(0, 5).toString(), "PGDMP");
  const restored = spawnSync("sh", [restore, join(root, file), target], { env, encoding: "utf8" });
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /^kids 4$/m);

  const c2 = new pg.Client({ connectionString: u.href });
  await c2.connect();
  await c2.query("CREATE TABLE monitoring_sessions (stopped_at timestamptz)");
  await c2.end();
  const fresh = mkdtempSync(join(tmpdir(), "clms-db-scripts-"));
  t.after(() => rmSync(fresh, { recursive: true, force: true }));
  shim(fresh);
  const drill = spawnSync("sh", [script("restart-drill.sh")], { env: shimEnv(fresh), encoding: "utf8" });
  assert.equal(drill.status, 2);
  assert.doesNotMatch(drill.stderr, /integer expression/);
  assert.match(drill.stderr, /turn monitoring on for a child first/);
});

test("restart-drill.sh says when the stack is not reachable", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "clms-db-scripts-"));
  try {
    shim(dir);
    const env = { ...shimEnv(dir), PGPORT: "1" };
    const res = spawnSync("sh", [script("restart-drill.sh")], { env, encoding: "utf8" });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /stack not reachable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
