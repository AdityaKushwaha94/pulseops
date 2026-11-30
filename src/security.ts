import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import { insertAuditEvent, type AuditEventInput } from "./audit.js";
import { config } from "./config.js";
import { inTransaction, pool } from "./db.js";
import { HttpError } from "./errors.js";
import { logger } from "./logger.js";
import { redis } from "./redis.js";

const sessionCookie = "pulseops_session";
const csrfCookie = "pulseops_csrf";
const sessionLifetimeSeconds = 12 * 60 * 60;
const sessionCacheSeconds = 30;
const passwordCost = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const dummyPasswordHash = [
  "scrypt",
  String(passwordCost.N),
  String(passwordCost.r),
  String(passwordCost.p),
  Buffer.from("PulseOpsSalt0001").toString("base64url"),
  Buffer.alloc(64).toString("base64url")
].join("$");

export type UserRole = "owner" | "admin" | "viewer";
export type AuthContext = {
  userId: string;
  organizationId: string;
  email: string;
  role: UserRole;
  csrfHash: string;
  expiresAt: number;
};
type AuthenticatedRequest = Request & { auth: AuthContext };
function derivePassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, passwordCost, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await derivePassword(password, salt);
  return ["scrypt", String(passwordCost.N), String(passwordCost.r), String(passwordCost.p), salt.toString("base64url"), derived.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, storedHash: string | undefined): Promise<boolean> {
  const [algorithm, n, r, p, encodedSalt, encodedHash] = (storedHash ?? dummyPasswordHash).split("$");
  const supported = algorithm === "scrypt" && n === String(passwordCost.N) && r === String(passwordCost.r) && p === String(passwordCost.p);
  const salt = Buffer.from(supported ? encodedSalt ?? "" : Buffer.from("PulseOpsSalt0001").toString("base64url"), "base64url");
  const expected = Buffer.from(supported ? encodedHash ?? "" : Buffer.alloc(64).toString("base64url"), "base64url");
  const actual = await derivePassword(password, salt);
  return supported && expected.length === actual.length && timingSafeEqual(actual, expected);
}

function hashSecret(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function readCookie(request: Request, name: string): string | undefined {
  const prefix = name + "=";
  for (const piece of (request.headers.cookie ?? "").split(";")) {
    const item = piece.trim();
    if (item.startsWith(prefix)) return item.slice(prefix.length);
  }
  return undefined;
}

function sessionCacheKey(tokenHash: string): string {
  return "pulseops:auth:session:" + tokenHash;
}

function cookie(name: string, value: string, options: { httpOnly: boolean; maxAge: number }): string {
  return [
    name + "=" + value,
    "Path=/",
    "SameSite=Strict",
    "Max-Age=" + options.maxAge,
    ...(options.httpOnly ? ["HttpOnly"] : []),
    ...(config.isProduction ? ["Secure"] : [])
  ].join("; ");
}

export function setSessionCookies(response: Response, sessionToken: string, csrfToken: string): void {
  response.setHeader("Set-Cookie", [
    cookie(sessionCookie, sessionToken, { httpOnly: true, maxAge: sessionLifetimeSeconds }),
    cookie(csrfCookie, csrfToken, { httpOnly: false, maxAge: sessionLifetimeSeconds })
  ]);
}

export function clearSessionCookies(response: Response): void {
  response.setHeader("Set-Cookie", [
    cookie(sessionCookie, "", { httpOnly: true, maxAge: 0 }),
    cookie(csrfCookie, "", { httpOnly: false, maxAge: 0 })
  ]);
}

export async function createUserSession(
  userId: string,
  expectedPasswordHash?: string,
  auditEvent?: AuditEventInput
): Promise<{ token: string; csrfToken: string }> {
  const token = randomBytes(32).toString("base64url");
  const csrfToken = randomBytes(32).toString("base64url");
  const tokenHash = hashSecret(token);
  const csrfHash = hashSecret(csrfToken);
  const expiresAt = Date.now() + sessionLifetimeSeconds * 1000;
  const client = await pool.connect();
  let cacheWritten = false;
  try {
    await client.query("BEGIN");
    const result = await client.query<{ id: string; organization_id: string; email: string; role: UserRole; password_hash: string }>(
      "SELECT id, organization_id, email, role, password_hash FROM users WHERE id = $1 AND active FOR UPDATE",
      [userId]
    );
    const user = result.rows[0];
    if (!user) throw new HttpError(401, "Account is disabled.");
    if (expectedPasswordHash && user.password_hash !== expectedPasswordHash) {
      throw new HttpError(401, "Your password changed during sign-in. Try again with the new password.");
    }
    await client.query(
      "INSERT INTO user_sessions (token_hash, user_id, csrf_hash, expires_at) VALUES ($1, $2, $3, to_timestamp($4 / 1000.0))",
      [tokenHash, userId, csrfHash, expiresAt]
    );
    if (auditEvent) await insertAuditEvent(client, auditEvent);
    const session: AuthContext = {
      userId: user.id,
      organizationId: user.organization_id,
      email: user.email,
      role: user.role,
      csrfHash,
      expiresAt
    };
    await redis.set(sessionCacheKey(tokenHash), JSON.stringify(session), { EX: sessionCacheSeconds });
    cacheWritten = true;
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (cacheWritten) await redis.del(sessionCacheKey(tokenHash)).catch(() => undefined);
    if (error instanceof HttpError) throw error;
    logger.error({ err: error }, "Could not create a browser session");
    throw new HttpError(503, "Authentication is temporarily unavailable.");
  } finally {
    client.release();
  }
  return { token, csrfToken };
}

export async function revokeUserSession(request: Request, auditEvent?: AuditEventInput): Promise<void> {
  const token = readCookie(request, sessionCookie);
  const tokenHash = token ? hashSecret(token) : undefined;
  await inTransaction(async (client) => {
    if (tokenHash) await client.query("DELETE FROM user_sessions WHERE token_hash = $1", [tokenHash]);
    if (auditEvent) await insertAuditEvent(client, auditEvent);
  });
  if (tokenHash) {
    await redis.del(sessionCacheKey(tokenHash)).catch((error: unknown) => {
      logger.warn({ err: error }, "Session cache invalidation failed during sign-out");
    });
  }
}

export async function invalidateSessionTokenHashes(tokenHashes: string[], userId?: string): Promise<void> {
  if (tokenHashes.length === 0) return;
  await redis.unlink(tokenHashes.map(sessionCacheKey)).catch((error: unknown) => {
    logger.warn({ err: error, userId }, "Session cache invalidation failed while revoking user sessions");
  });
}

export async function revokeAllUserSessions(userId: string): Promise<void> {
  const result = await pool.query<{ token_hash: string }>("DELETE FROM user_sessions WHERE user_id = $1 RETURNING token_hash", [userId]);
  await invalidateSessionTokenHashes(result.rows.map((row) => row.token_hash), userId);
}

async function loadAuthContext(request: Request): Promise<AuthContext> {
  const token = readCookie(request, sessionCookie);
  if (!token || token.length > 128) throw new HttpError(401, "Sign in to continue.");
  const tokenHash = hashSecret(token);
  let cached: string | null;
  try {
    cached = await redis.get(sessionCacheKey(tokenHash));
  } catch (error) {
    logger.error({ err: error }, "Session cache is unavailable");
    throw new HttpError(503, "Authentication is temporarily unavailable.");
  }
  if (cached) {
    try {
      const session = JSON.parse(cached) as AuthContext;
      if (session.expiresAt > Date.now()) return session;
    } catch {
      await redis.del(sessionCacheKey(tokenHash)).catch(() => undefined);
    }
  }

  try {
    const result = await pool.query<AuthContext>(
      "SELECT u.id AS \"userId\", u.organization_id AS \"organizationId\", u.email, u.role, s.csrf_hash AS \"csrfHash\", (extract(epoch FROM s.expires_at) * 1000)::bigint AS \"expiresAt\"\n" +
      "FROM user_sessions s JOIN users u ON u.id = s.user_id\n" +
      "WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active",
      [tokenHash]
    );
    const session = result.rows[0];
    if (!session) throw new HttpError(401, "Your session expired. Sign in again.");
    session.expiresAt = Number(session.expiresAt);
    const ttl = Math.max(1, Math.min(sessionCacheSeconds, Math.floor((session.expiresAt - Date.now()) / 1000)));
    await redis.set(sessionCacheKey(tokenHash), JSON.stringify(session), { EX: ttl });
    return session;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    logger.error({ err: error }, "Could not validate the browser session");
    throw new HttpError(503, "Authentication is temporarily unavailable.");
  }
}

export const requireUser: RequestHandler = (request, _response, next) => {
  void loadAuthContext(request)
    .then((auth) => {
      (request as AuthenticatedRequest).auth = auth;
      next();
    })
    .catch(next);
};

export function authContext(request: Request): AuthContext {
  return (request as AuthenticatedRequest).auth;
}

export const requireCsrf: RequestHandler = (request, _response, next) => {
  const auth = authContext(request);
  const cookieToken = readCookie(request, csrfCookie) ?? "";
  const headerToken = request.get("x-csrf-token") ?? "";
  const cookieBytes = Buffer.from(cookieToken);
  const headerBytes = Buffer.from(headerToken);
  const storedHash = Buffer.from(auth.csrfHash, "hex");
  const suppliedHash = Buffer.from(hashSecret(headerToken), "hex");
  if (
    cookieBytes.length === 0 ||
    cookieBytes.length !== headerBytes.length ||
    !timingSafeEqual(cookieBytes, headerBytes) ||
    storedHash.length !== suppliedHash.length ||
    !timingSafeEqual(storedHash, suppliedHash)
  ) {
    next(new HttpError(403, "Request verification failed. Refresh the page and try again."));
    return;
  }
  next();
};

export function requireRole(...roles: UserRole[]): RequestHandler {
  return (request, _response, next) => {
    if (!roles.includes(authContext(request).role)) {
      next(new HttpError(403, "Your account does not have permission to perform this action."));
      return;
    }
    next();
  };
}

export async function ensureBootstrapUser(): Promise<void> {
  const existing = await pool.query("SELECT 1 FROM users LIMIT 1");
  if (existing.rowCount) return;
  if (!config.bootstrapEmail || !config.bootstrapPassword) {
    throw new Error("No PulseOps users exist. Set PULSEOPS_BOOTSTRAP_EMAIL and PULSEOPS_BOOTSTRAP_PASSWORD for the first startup.");
  }
  const passwordHash = await hashPassword(config.bootstrapPassword);
  await inTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(81025, 7)");
    const users = await client.query("SELECT 1 FROM users LIMIT 1");
    if (users.rowCount) return;
    const userId = randomUUID();
    await client.query(
      "INSERT INTO users (id, organization_id, email, password_hash, role) VALUES ($1, 'default', $2, $3, 'owner')",
      [userId, config.bootstrapEmail, passwordHash]
    );
    await insertAuditEvent(client, {
      organizationId: "default",
      actorUserId: userId,
      actorEmail: config.bootstrapEmail,
      targetUserId: userId,
      targetEmail: config.bootstrapEmail,
      eventType: "workspace.owner.bootstrapped"
    });
  });
  logger.info({ email: config.bootstrapEmail }, "Created the initial PulseOps owner account");
}

export function hashAgentToken(token: string): string {
  return hashSecret(token);
}

export function tokenHashMatches(token: string, digest: string): boolean {
  const supplied = Buffer.from(hashAgentToken(token), "hex");
  const stored = Buffer.from(digest, "hex");
  return supplied.length === stored.length && timingSafeEqual(supplied, stored);
}
