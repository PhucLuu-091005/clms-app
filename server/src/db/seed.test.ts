import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, seed } from "./migrate.js";
import { freshDatabase, testDatabaseUrl } from "./test-db.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

describe.skipIf(!testDatabaseUrl)("seed", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let client: pg.Client;
  const linked = () =>
    client.query(`
      SELECT p.email, p.password_hash, c.id AS child_id, d.external_id, d.export_file
      FROM parents p JOIN children c ON c.parent_id = p.id JOIN devices d ON d.child_id = c.id
      ORDER BY p.email`);

  beforeAll(async () => {
    db = await freshDatabase();
    client = db.client;
    await migrate(client);
    await seed(client);
  });
  afterAll(() => db.drop());

  it("creates 2 parents, each with 1 child linked to 1 device and its export file", async () => {
    const { rows } = await linked();
    expect(rows.map((r) => r.email)).toEqual(["parent.a@clms.test", "parent.b@clms.test"]);
    expect(new Set(rows.map((r) => r.child_id)).size).toBe(2);
    for (const row of rows) expect(existsSync(REPO_ROOT + row.export_file), row.export_file).toBe(true);
  });

  it("stores only a bcrypt hash of the demo password", async () => {
    for (const { password_hash } of (await linked()).rows) {
      expect(password_hash).not.toContain("Clms-demo-2026");
      expect(await bcrypt.compare("Clms-demo-2026", password_hash)).toBe(true);
    }
  });

  it("changes nothing when run again", async () => {
    const before = (await linked()).rows;
    await seed(client);
    expect((await linked()).rows).toEqual(before);
    const { rows } = await client.query("SELECT (SELECT count(*) FROM parents)::int AS parents, (SELECT count(*) FROM children)::int AS children");
    expect(rows[0]).toEqual({ parents: 2, children: 2 });
  });

  it("links export files in the assumed Arduino Cloud format: time,value with lat/lon JSON", async () => {
    for (const { export_file } of (await linked()).rows) {
      const [header, ...lines] = readFileSync(REPO_ROOT + export_file, "utf8").trim().split("\n");
      expect(header).toBe("time,value");
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        const [, time, json] = line.match(/^([^,]+),"(.*)"$/) ?? [];
        expect(Number.isNaN(Date.parse(time!)), line).toBe(false);
        const { lat, lon } = JSON.parse(json!.replaceAll('""', '"'));
        expect(Math.abs(lat), line).toBeLessThanOrEqual(90);
        expect(Math.abs(lon), line).toBeLessThanOrEqual(180);
      }
    }
  });

  it("restores the export file of a device that was replaced and linked again", async () => {
    const before = (await linked()).rows;
    await client.query("UPDATE devices SET external_id = 'tmp', export_file = NULL WHERE external_id = 'phone-child-a'");
    await client.query("UPDATE devices SET external_id = 'phone-child-a' WHERE external_id = 'tmp'");
    await seed(client);
    expect((await linked()).rows).toEqual(before);
  });

  it("leaves the export file of a different device alone", async () => {
    await client.query("UPDATE devices SET external_id = 'other', export_file = NULL WHERE external_id = 'phone-child-b'");
    await seed(client);
    const { rows } = await client.query("SELECT export_file FROM devices WHERE external_id = 'other'");
    expect(rows[0].export_file).toBeNull();
  });
});
