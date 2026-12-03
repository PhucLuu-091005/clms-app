import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";
import type pg from "pg";

const COOKIE = "clms_session";
const SESSION_SECONDS = 8 * 3600;
const cookieOptions = { httpOnly: true, secure: true, sameSite: "strict", path: "/" } as const;
// An unknown email still costs one bcrypt compare, so timing does not reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync(randomUUID(), 10);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function fail(res: express.Response, status: number, code: string, message: string, details?: object): void {
  res.status(status).json(details ? { code, message, details } : { code, message });
}

function readCredentials(body: unknown): { email: string; password: string } | string {
  const { email, password } = (body ?? {}) as Record<string, unknown>;
  // The length cap runs first: EMAIL backtracks quadratically on a long run of dots.
  if (typeof email !== "string" || email.length > 254 || !EMAIL.test(email.trim())) {
    return "email must be a valid email address";
  }
  // Code points, as JSON Schema maxLength counts them; bytes, because bcrypt ignores every byte after 72.
  const length = typeof password === "string" ? [...password].length : 0;
  if (typeof password !== "string" || length < 8 || length > 72 || Buffer.byteLength(password) > 72) {
    return "password must be 8 to 72 characters and at most 72 UTF-8 bytes";
  }
  return { email: email.trim().toLowerCase(), password };
}

function startSession(res: express.Response, parentId: string, secret: string): express.Response {
  const token = jwt.sign({ sub: parentId }, secret, { algorithm: "HS256", expiresIn: SESSION_SECONDS });
  return res.cookie(COOKIE, token, { ...cookieOptions, maxAge: SESSION_SECONDS * 1000 });
}

export function publicAuthRoutes(pool: pg.Pool, secret: string): express.Router {
  const router = express.Router();
  router.post("/auth/register", express.json(), async (req, res) => {
    const creds = readCredentials(req.body);
    if (typeof creds === "string") return fail(res, 400, "VALIDATION", creds);
    const hash = await bcrypt.hash(creds.password, 10);
    let parent;
    try {
      ({ rows: [parent] } = await pool.query(
        "INSERT INTO parents (email, password_hash) VALUES ($1, $2) RETURNING id, email",
        [creds.email, hash],
      ));
    } catch (err) {
      if ((err as { code?: string }).code === "23505") return fail(res, 409, "CONFLICT", "The email is already registered");
      throw err;
    }
    startSession(res, parent.id, secret).status(201).json(parent);
  });
  router.post("/auth/login", express.json(), async (req, res) => {
    const creds = readCredentials(req.body);
    if (typeof creds === "string") return fail(res, 400, "VALIDATION", creds);
    const { rows } = await pool.query("SELECT id, email, password_hash FROM parents WHERE lower(email) = $1", [
      creds.email,
    ]);
    const parent = rows[0];
    const match = await bcrypt.compare(creds.password, parent?.password_hash ?? DUMMY_HASH);
    if (!parent || !match) return fail(res, 401, "UNAUTHORIZED", "Email or password is wrong");
    startSession(res, parent.id, secret).json({ id: parent.id, email: parent.email });
  });
  return router;
}

export function readSession(cookieHeader: string | undefined, secret: string): { parentId: string; exp: number } | undefined {
  const token = cookieHeader
    ?.split(/;\s*/)
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  let claims: jwt.JwtPayload;
  try {
    claims = jwt.verify(token ?? "", secret, { algorithms: ["HS256"] }) as jwt.JwtPayload;
  } catch {
    return undefined;
  }
  const { sub, exp } = claims;
  return typeof sub === "string" && UUID.test(sub) && typeof exp === "number" ? { parentId: sub, exp } : undefined;
}

export function requireAuth(secret: string): express.RequestHandler {
  return (req, res, next) => {
    const session = readSession(req.headers.cookie, secret);
    if (!session) return fail(res, 401, "UNAUTHORIZED", "Log in first");
    res.locals.parentId = session.parentId;
    next();
  };
}

export function privateAuthRoutes(pool: pg.Pool): express.Router {
  const router = express.Router();
  router.get("/auth/me", async (_req, res) => {
    const { rows } = await pool.query("SELECT id, email FROM parents WHERE id = $1", [res.locals.parentId]);
    if (!rows[0]) return fail(res, 401, "UNAUTHORIZED", "Log in first");
    res.json(rows[0]);
  });
  router.post("/auth/logout", (_req, res) => {
    res.cookie(COOKIE, "", { ...cookieOptions, maxAge: 0 }).status(204).end();
  });
  return router;
}
