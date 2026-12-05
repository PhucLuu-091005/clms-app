import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./index.js";
import { migrate } from "./db/migrate.js";
import { freshDatabase, testDatabaseUrl } from "./db/test-db.js";

const SECRET = "test-secret-test-secret-test-secret-0123";
const LB1 = "https://localhost:18443";
const LB2 = "https://localhost:18444";

describe.skipIf(!testDatabaseUrl)("helmet and CORS (CM-61, D7-2, D7-7)", () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let pool: pg.Pool;
  let server: import("node:http").Server;
  let base: string;

  beforeAll(async () => {
    db = await freshDatabase();
    await migrate(db.client);
    pool = new pg.Pool({ connectionString: db.url });
    server = await new Promise((resolve) => {
      const s = createApp(pool, SECRET, undefined, { corsOrigins: [LB1, LB2] }).listen(0, "127.0.0.1", () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.close();
    await pool.end();
    await db.drop();
  });

  it("answers with helmet headers and without HSTS", async () => {
    const res = await fetch(`${base}/auth/me`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res.headers.get("strict-transport-security")).toBeNull();
    expect(res.headers.get("x-powered-by")).toBeNull();
  });

  it("allows a listed origin with credentials", async () => {
    for (const origin of [LB1, LB2]) {
      const res = await fetch(`${base}/auth/me`, { headers: { origin } });
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("access-control-allow-credentials")).toBe("true");
      expect(res.headers.get("vary")).toMatch(/Origin/);
    }
  });

  it("answers a preflight from a listed origin with 204 and the allowed methods", async () => {
    const res = await fetch(`${base}/alerts/x/ack`, {
      method: "OPTIONS",
      headers: { origin: LB2, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(LB2);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    expect(res.headers.get("access-control-allow-methods")).toMatch(/PUT/);
    expect(res.headers.get("access-control-allow-headers")).toMatch(/Content-Type/i);
  });

  it("gives an unlisted origin no CORS headers, on a request or a preflight", async () => {
    const plain = await fetch(`${base}/auth/me`, { headers: { origin: "https://evil.example" } });
    const preflight = await fetch(`${base}/children`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    for (const res of [plain, preflight]) {
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
      expect(res.headers.get("access-control-allow-methods")).toBeNull();
      expect(res.headers.get("vary")).toMatch(/Origin/);
    }
  });
});
