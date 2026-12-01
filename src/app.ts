import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import compression from "compression";
import express, { type Request, type RequestHandler, type Response } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { collectDefaultMetrics, Counter, Registry } from "@prometheus-io/client";
import { z } from "zod";
import type { PoolClient } from "pg";
import { generateFleetSuggestions } from "./ai.js";
import { auditEventFromRequest, hashAuditSubject, insertAuditEvent, recordAuditEvent } from "./audit.js";
import { config, defaultThresholds } from "./config.js";
import { inTransaction, pool } from "./db.js";
import { errorHandler, HttpError } from "./errors.js";
import { logger } from "./logger.js";
import { redis } from "./redis.js";
import {
  alertStatusSchema,
  loginSchema,
  metricInputSchema,
  metricsRangeSchema,
  passwordChangeSchema,
  serverInputSchema,
  thresholdsSchema,
  userInputSchema,
  userStatusSchema
} from "./schemas.js";
import {
  type AuthContext,
  authContext,
  clearSessionCookies,
  createUserSession,
  hashAgentToken,
  hashPassword,
  invalidateSessionTokenHashes,
  requireCsrf,
  requireRole,
  requireUser,
  revokeAllUserSessions,
  revokeUserSession,
  setSessionCookies,
  tokenHashMatches,
  verifyPassword
} from "./security.js";
import { getThresholds, saveMetric } from "./services/metrics.js";
import { cachedJson, invalidateCachedJson, invalidateServerPageCache } from "./services/cache.js";
import { eventsHandler, publishDashboardRefresh, startEventSubscriber } from "./services/events.js";

const app = express();
const staticDir = join(dirname(fileURLToPath(import.meta.url)), "web");
const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: "pulseops_" });
const requestCounter = new Counter({
  name: "pulseops_http_requests_total",
  help: "Completed HTTP requests.",
  labelNames: ["method", "route", "status"] as const,
  registers: [registry]
});

if (config.trustProxy) app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(pinoHttp({
  logger,
  genReqId: (request) => {
    const requestId = request.headers["x-request-id"];
    return typeof requestId === "string" && /^[A-Za-z0-9._:-]{1,100}$/.test(requestId) ? requestId : randomUUID();
  },
  customLogLevel: (_request, response, error) => error || response.statusCode >= 500 ? "error" : response.statusCode >= 400 ? "warn" : "info",
  serializers: { req: (request) => ({ id: request.id, method: request.method, url: request.url }) }
}));
app.use((request, response, next) => {
  response.setHeader("X-Request-Id", String(request.id));
  response.once("finish", () => {
    const route = request.route?.path ? String(request.baseUrl) + String(request.route.path) : "unmatched";
    requestCounter.inc({ method: request.method, route, status: String(response.statusCode) });
  });
  next();
});
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'", "data:"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      imgSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      upgradeInsecureRequests: config.isProduction ? [] : null
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(compression({
  filter: (request, response) => request.path === "/api/events" ? false : compression.filter(request, response),
  threshold: 1024
}));
app.use(express.json({ limit: "32kb", strict: true }));
app.use("/api", (_request, response, next) => {
  response.setHeader("Cache-Control", "no-store");
  next();
});
app.use("/assets", express.static(staticDir, { maxAge: config.isProduction ? "5m" : 0 }));

async function consumeRateLimit(bucket: string, identity: string, limit: number, windowSeconds: number): Promise<void> {
  try {
    const key = "pulseops:rate:" + bucket + ":" + identity;
    const count = await redis.eval(
      "local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; return count",
      { keys: [key], arguments: [String(windowSeconds)] }
    );
    if (Number(count) > limit) throw new HttpError(429, "Too many requests. Retry after the current rate limit window.");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    logger.error({ err: error, bucket }, "Shared rate limiter is unavailable");
    throw new HttpError(503, "Request protection is temporarily unavailable.");
  }
}

function redisRateLimit(bucket: string, limit: number, windowSeconds: number, identity: (request: Request) => string): RequestHandler {
  return async (request, response, next) => {
    try {
      await consumeRateLimit(bucket, identity(request), limit, windowSeconds);
      next();
    } catch (error) {
      if (error instanceof HttpError && error.status === 429) response.setHeader("Retry-After", String(windowSeconds));
      next(error);
    }
  };
}

const adminRouter = express.Router();
adminRouter.use(requireUser);
adminRouter.use(redisRateLimit("management-user", 600, 60, (request) => authContext(request).userId));
adminRouter.use((request, response, next) => {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
    requireCsrf(request, response, next);
    return;
  }
  next();
});

const authRouter = express.Router();
async function auditedMutation<T>(
  request: Request,
  auth: AuthContext,
  eventType: string,
  operation: (client: PoolClient) => Promise<T>,
  details: Record<string, string | number | boolean | null> = {},
  target: (result: T) => { targetUserId?: string | null; targetEmail?: string | null } = () => ({})
): Promise<T> {
  return inTransaction(async (client) => {
    const result = await operation(client);
    await insertAuditEvent(client, auditEventFromRequest(request, eventType, {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      actorEmail: auth.email,
      ...target(result)
    }, details));
    return result;
  });
}

authRouter.post("/auth/login", async (request, response) => {
  const origin = request.get("origin");
  let originHost = "";
  try {
    originHost = new URL(origin ?? "").host.toLowerCase();
  } catch {
    throw new HttpError(403, "Sign-in must come from this PulseOps origin.");
  }
  if (!originHost || originHost !== request.get("host")?.toLowerCase()) {
    throw new HttpError(403, "Sign-in must come from this PulseOps origin.");
  }
  const input = loginSchema.parse(request.body);
  const subjectHash = hashAuditSubject(input.email);
  await Promise.all([
    consumeRateLimit("login-ip-email", (request.ip || "unknown") + ":" + subjectHash, 10, 60),
    consumeRateLimit("login-email", subjectHash, 30, 15 * 60)
  ]);
  const result = await pool.query<{ id: string; organization_id: string; email: string; role: "owner" | "admin" | "viewer"; active: boolean; password_hash: string }>(
    "SELECT id, organization_id, email, role, active, password_hash FROM users WHERE lower(email) = lower($1) LIMIT 1",
    [input.email]
  );
  const user = result.rows[0];
  const passwordMatches = await verifyPassword(input.password, user?.password_hash);
  if (!user || !user.active || !passwordMatches) {
    await recordAuditEvent(auditEventFromRequest(request, "auth.login.failed", {
      organizationId: user?.organization_id ?? "default",
      targetUserId: user?.id ?? null,
      targetEmail: user?.email ?? null,
      subjectHash
    }, { reason: "invalid_credentials" }));
    throw new HttpError(401, "Email or password is incorrect.");
  }
  const session = await createUserSession(user.id, user.password_hash, auditEventFromRequest(request, "auth.login.succeeded", {
    organizationId: user.organization_id,
    actorUserId: user.id,
    actorEmail: user.email
  }, { method: "password" }));
  setSessionCookies(response, session.token, session.csrfToken);
  response.json({ user: { id: user.id, email: user.email, role: user.role } });
});

authRouter.get("/auth/me", requireUser, (request, response) => {
  const user = authContext(request);
  response.json({ user: { id: user.userId, email: user.email, role: user.role } });
});

authRouter.post("/auth/logout", requireUser, requireCsrf, async (request, response) => {
  const auth = authContext(request);
  await revokeUserSession(request, auditEventFromRequest(request, "auth.logout.succeeded", {
    organizationId: auth.organizationId,
    actorUserId: auth.userId,
    actorEmail: auth.email
  }));
  clearSessionCookies(response);
  response.status(204).end();
});

authRouter.post("/auth/password", requireUser, requireCsrf, async (request, response) => {
  const user = authContext(request);
  await consumeRateLimit("password-change-user", user.userId, 5, 15 * 60);
  const input = passwordChangeSchema.parse(request.body);
  const current = await pool.query<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1 AND active", [user.userId]);
  if (!await verifyPassword(input.current_password, current.rows[0]?.password_hash)) {
    await recordAuditEvent(auditEventFromRequest(request, "auth.password.change_failed", {
      organizationId: user.organizationId,
      actorUserId: user.userId,
      actorEmail: user.email
    }, { reason: "invalid_current_password" }));
    throw new HttpError(401, "Current password is incorrect.");
  }
  const oldPasswordHash = current.rows[0]?.password_hash;
  const newPasswordHash = await hashPassword(input.new_password);
  await inTransaction(async (client) => {
    const changed = await client.query<{ email: string }>(
      "UPDATE users SET password_hash = $3 WHERE id = $1 AND active AND password_hash = $2 RETURNING email",
      [user.userId, oldPasswordHash, newPasswordHash]
    );
    if (!changed.rows[0]) throw new HttpError(409, "Your password changed during this request. Sign in again and retry.");
    await insertAuditEvent(client, auditEventFromRequest(request, "auth.password.changed", {
      organizationId: user.organizationId,
      actorUserId: user.userId,
      actorEmail: changed.rows[0].email
    }));
  });
  await revokeAllUserSessions(user.userId);
  const session = await createUserSession(user.userId, newPasswordHash);
  setSessionCookies(response, session.token, session.csrfToken);
  response.json({ status: "password_changed" });
});

type ServerDbRow = {
  id: string;
  name: string;
  hostname: string;
  region: string;
  enabled: boolean;
  is_demo: boolean;
  last_seen: Date | null;
  created_at?: Date;
  cpu: number | string | null;
  memory: number | string | null;
  disk: number | string | null;
  memory_total_gb?: number | string | null;
  disk_total_gb?: number | string | null;
  load_1m?: number | string | null;
  uptime_seconds?: number | string | null;
  recorded_at: Date | null;
};

function serverDto(row: ServerDbRow) {
  return {
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    region: row.region,
    enabled: row.enabled,
    is_demo: row.is_demo,
    last_seen: row.last_seen,
    metrics: row.recorded_at === null ? null : {
      timestamp: row.recorded_at,
      cpu: Number(row.cpu),
      memory: Number(row.memory),
      disk: Number(row.disk),
      memory_total_gb: Number(row.memory_total_gb ?? 0),
      disk_total_gb: Number(row.disk_total_gb ?? 0),
      load_1m: Number(row.load_1m ?? 0),
      uptime_seconds: Number(row.uptime_seconds ?? 0)
    }
  };
}

app.get("/", (_request, response) => response.sendFile(join(staticDir, "index.html")));
app.get("/healthz", (_request, response) => response.status(200).json({ status: "ok" }));
app.get("/readyz", async (_request, response) => {
  try {
    await Promise.all([pool.query("SELECT 1"), redis.ping()]);
    response.status(200).json({ status: "ready" });
  } catch {
    response.status(503).json({ status: "not_ready" });
  }
});
app.get("/api/health", (_request, response) => response.json({ status: "ok", service: "pulseops-api" }));
app.get("/metrics", requireUser, async (_request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", registry.contentType);
  response.send(await registry.metrics());
});

app.get("/api/events", requireUser, redisRateLimit("events-user", 20, 60, (request) => authContext(request).userId), eventsHandler);

adminRouter.get("/users", requireRole("owner"), async (request, response) => {
  const auth = authContext(request);
  const query = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
    q: z.string().trim().max(80).default("")
  }).parse(request.query);
  const pattern = "%" + query.q.toLowerCase() + "%";
  const [count, result] = await Promise.all([
    pool.query<{ total: string }>(
      "SELECT count(*) AS total FROM users WHERE organization_id = $1 AND lower(email) LIKE $2",
      [auth.organizationId, pattern]
    ),
    pool.query(
      "SELECT id, email, role, active, created_at FROM users WHERE organization_id = $1 AND lower(email) LIKE $2 ORDER BY lower(email) LIMIT $3 OFFSET $4",
      [auth.organizationId, pattern, query.limit, query.offset]
    )
  ]);
  response.json({ items: result.rows, total: Number(count.rows[0]?.total ?? 0), limit: query.limit, offset: query.offset });
});

adminRouter.get("/audit-events", requireRole("owner"), async (request, response) => {
  const query = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    before: z.string().max(160).optional()
  }).parse(request.query);
  const auth = authContext(request);
  let result;
  if (query.before) {
    let decoded = "";
    try {
      decoded = Buffer.from(query.before, "base64url").toString("utf8");
    } catch {
      throw new HttpError(400, "Audit cursor is invalid.");
    }
    const separator = decoded.lastIndexOf("\n");
    const createdAt = decoded.slice(0, separator);
    const id = decoded.slice(separator + 1);
    if (separator < 1 || !Number.isFinite(Date.parse(createdAt)) || !/^\d+$/.test(id)) {
      throw new HttpError(400, "Audit cursor is invalid.");
    }
    result = await pool.query(
      "SELECT id::text, event_type, actor_user_id, actor_email, target_user_id, target_email, request_id, source_ip, user_agent, details, created_at, created_at::text AS cursor_created_at\n" +
      "FROM audit_events WHERE organization_id = $1 AND (created_at, id) < ($2::timestamptz, $3::bigint)\n" +
      "ORDER BY created_at DESC, id DESC LIMIT $4",
      [auth.organizationId, createdAt, id, query.limit + 1]
    );
  } else {
    result = await pool.query(
      "SELECT id::text, event_type, actor_user_id, actor_email, target_user_id, target_email, request_id, source_ip, user_agent, details, created_at, created_at::text AS cursor_created_at\n" +
      "FROM audit_events WHERE organization_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
      [auth.organizationId, query.limit + 1]
    );
  }
  const hasMore = result.rows.length > query.limit;
  const items = result.rows.slice(0, query.limit);
  const last = items.at(-1) as { id: string; cursor_created_at: string } | undefined;
  const nextCursor = hasMore && last
    ? Buffer.from(last.cursor_created_at + "\n" + last.id).toString("base64url")
    : null;
  response.json({ items, next_cursor: nextCursor });
});

adminRouter.post("/users", requireRole("owner"), async (request, response) => {
  const auth = authContext(request);
  const input = userInputSchema.parse(request.body);
  const userId = randomUUID();
  const email = input.email.toLowerCase();
  try {
    const passwordHash = await hashPassword(input.password);
    const user = await auditedMutation(request, auth, "workspace.member.created", async (client) => {
      const result = await client.query<{ id: string; email: string; role: string; active: boolean; created_at: Date }>(
        "INSERT INTO users (id, organization_id, email, password_hash, role) VALUES ($1, $2, $3, $4, $5)\n" +
        "RETURNING id, email, role, active, created_at",
        [userId, auth.organizationId, email, passwordHash, input.role]
      );
      return result.rows[0]!;
    }, { role: input.role }, (created) => ({ targetUserId: created.id, targetEmail: created.email }));
    response.status(201).json(user);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      throw new HttpError(409, "An account with this email already exists.");
    }
    throw error;
  }
});

adminRouter.patch("/users/:userId", requireRole("owner"), async (request, response) => {
  const auth = authContext(request);
  const userId = z.string().uuid().parse(request.params.userId);
  if (userId === auth.userId) throw new HttpError(400, "You cannot disable your own account.");
  const input = userStatusSchema.parse(request.body);
  const user = await auditedMutation(request, auth, input.active ? "workspace.member.enabled" : "workspace.member.disabled", async (client) => {
    const result = await client.query<{ id: string; email: string; role: string; active: boolean }>(
      "UPDATE users SET active = $3 WHERE id = $1 AND organization_id = $2 AND role <> 'owner'\n" +
      "RETURNING id, email, role, active",
      [userId, auth.organizationId, input.active]
    );
    if (result.rows[0]) return result.rows[0];
    const existing = await client.query<{ role: string }>("SELECT role FROM users WHERE id = $1 AND organization_id = $2", [userId, auth.organizationId]);
    if (existing.rowCount === 0) throw new HttpError(404, "User not found.");
    throw new HttpError(400, "The workspace owner account cannot be disabled here.");
  }, { active: input.active }, (updated) => ({ targetUserId: updated.id, targetEmail: updated.email }));
  if (!input.active) await revokeAllUserSessions(userId);
  response.json(user);
});

adminRouter.delete("/users/:userId", requireRole("owner"), async (request, response) => {
  const auth = authContext(request);
  const userId = z.string().uuid().parse(request.params.userId);
  if (userId === auth.userId) throw new HttpError(400, "You cannot remove your own account.");
  const result = await auditedMutation(request, auth, "workspace.member.removed", async (client) => {
    const existing = await client.query<{ id: string; email: string; role: string }>(
      "SELECT id, email, role FROM users WHERE id = $1 AND organization_id = $2 FOR UPDATE",
      [userId, auth.organizationId]
    );
    const member = existing.rows[0];
    if (!member) throw new HttpError(404, "Workspace member not found.");
    if (member.role === "owner") throw new HttpError(400, "The workspace owner account cannot be removed.");
    const sessions = await client.query<{ token_hash: string }>("DELETE FROM user_sessions WHERE user_id = $1 RETURNING token_hash", [userId]);
    const deleted = await client.query("DELETE FROM users WHERE id = $1 AND organization_id = $2 RETURNING id", [userId, auth.organizationId]);
    if (deleted.rowCount === 0) throw new HttpError(409, "Workspace member changed while being removed. Refresh and retry.");
    return { member, sessionHashes: sessions.rows.map((session) => session.token_hash) };
  }, {}, (removed) => ({ targetUserId: removed.member.id, targetEmail: removed.member.email }));
  await invalidateSessionTokenHashes(result.sessionHashes, userId);
  response.status(204).end();
});

adminRouter.post("/users/:userId/password", requireRole("owner"), async (request, response) => {
  const auth = authContext(request);
  const userId = z.string().uuid().parse(request.params.userId);
  const input = z.object({ password: z.string().min(14).max(1024) }).strict().parse(request.body);
  const passwordHash = await hashPassword(input.password);
  const updated = await auditedMutation(request, auth, "workspace.member.password_reset", async (client) => {
    const result = await client.query<{ id: string; email: string }>(
      "UPDATE users SET password_hash = $3 WHERE id = $1 AND organization_id = $2 AND role <> 'owner' RETURNING id, email",
      [userId, auth.organizationId, passwordHash]
    );
    if (!result.rows[0]) throw new HttpError(404, "Workspace member not found.");
    return result.rows[0];
  }, {}, (user) => ({ targetUserId: user.id, targetEmail: user.email }));
  await revokeAllUserSessions(updated.id);
  response.status(204).end();
});

adminRouter.get("/servers", async (request, response) => {
  const query = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
    q: z.string().trim().max(80).default("")
  }).parse(request.query);
  const auth = authContext(request);
  const version = await redis.get("pulseops:server-page-version") ?? "0";
  const search = query.q.toLowerCase();
  const page = await cachedJson("server-page:" + auth.organizationId + ":" + version + ":" + query.limit + ":" + query.offset + ":" + search, 2, async () => {
    const filter = search
      ? "WHERE s.organization_id = $1 AND (s.name ILIKE $2 OR s.hostname ILIKE $2 OR s.region ILIKE $2)"
      : "WHERE s.organization_id = $1";
    const searchTerm = "%" + search + "%";
    const values = search ? [auth.organizationId, searchTerm, query.limit, query.offset] : [auth.organizationId, query.limit, query.offset];
    const countValues = search ? [auth.organizationId, searchTerm] : [auth.organizationId];
    const limitParameter = search ? "$3" : "$2";
    const offsetParameter = search ? "$4" : "$3";
    const [count, rows] = await Promise.all([
      pool.query<{ total: string }>("SELECT count(*) AS total FROM servers s " + filter, countValues),
      pool.query<ServerDbRow>(
        "SELECT s.id, s.name, s.hostname, s.region, s.enabled, s.is_demo, s.last_seen,\n" +
        "m.cpu, m.memory, m.disk, m.memory_total_gb, m.disk_total_gb, m.load_1m, m.uptime_seconds, m.recorded_at\n" +
        "FROM servers s LEFT JOIN LATERAL (\n" +
        "  SELECT cpu, memory, disk, memory_total_gb, disk_total_gb, load_1m, uptime_seconds, recorded_at\n" +
        "  FROM metrics WHERE server_id = s.id ORDER BY recorded_at DESC LIMIT 1\n" +
        ") m ON true " + filter + " ORDER BY lower(s.name), s.id LIMIT " + limitParameter + " OFFSET " + offsetParameter,
        values
      )
    ]);
    return { items: rows.rows.map(serverDto), total: Number(count.rows[0]?.total ?? 0), limit: query.limit, offset: query.offset };
  });
  response.json(page);
});

adminRouter.post("/servers", requireRole("owner", "admin"), async (request, response) => {
  const auth = authContext(request);
  const input = serverInputSchema.parse(request.body);
  const id = randomUUID();
  const agentToken = randomBytes(32).toString("base64url");
  await pool.query(
    "INSERT INTO servers (id, name, hostname, region, token_hash, organization_id) VALUES ($1, $2, $3, $4, $5, $6)",
    [id, input.name, input.hostname, input.region, hashAgentToken(agentToken), auth.organizationId]
  );
  await Promise.all([invalidateServerPageCache(), invalidateCachedJson("overview:" + auth.organizationId)]);
  await publishDashboardRefresh(auth.organizationId);
  response.status(201).json({ id, ...input, agent_token: agentToken });
});

adminRouter.post("/servers/:serverId/rotate-token", requireRole("owner", "admin"), async (request, response) => {
  const auth = authContext(request);
  const serverId = z.string().min(1).max(100).parse(request.params.serverId);
  const agentToken = randomBytes(32).toString("base64url");
  const server = await inTransaction(async (client) => {
    const updated = await client.query<{ id: string; name: string }>(
      "UPDATE servers SET token_hash = $3 WHERE id = $1 AND organization_id = $2 RETURNING id, name",
      [serverId, auth.organizationId, hashAgentToken(agentToken)]
    );
    const row = updated.rows[0];
    if (!row) throw new HttpError(404, "Server not found.");
    await insertAuditEvent(client, auditEventFromRequest(request, "server.agent_token.rotated", {
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      actorEmail: auth.email
    }, { server_id: row.id, server_name: row.name }));
    return row;
  });
  response.json({ id: server.id, agent_token: agentToken });
});

adminRouter.put("/servers/:serverId", requireRole("owner", "admin"), async (request, response) => {
  const auth = authContext(request);
  const input = serverInputSchema.parse(request.body);
  const serverId = z.string().parse(request.params.serverId);
  const result = await pool.query(
    "UPDATE servers SET name = $3, hostname = $4, region = $5 WHERE id = $1 AND organization_id = $2 RETURNING id",
    [serverId, auth.organizationId, input.name, input.hostname, input.region]
  );
  if (result.rowCount === 0) throw new HttpError(404, "Server not found");
  await Promise.all([invalidateServerPageCache(), invalidateCachedJson("overview:" + auth.organizationId)]);
  await publishDashboardRefresh(auth.organizationId);
  response.json({ id: serverId, ...input });
});

adminRouter.delete("/servers/:serverId", requireRole("owner", "admin"), async (request, response) => {
  const auth = authContext(request);
  const serverId = z.string().parse(request.params.serverId);
  const result = await pool.query("DELETE FROM servers WHERE id = $1 AND organization_id = $2 RETURNING id", [serverId, auth.organizationId]);
  if (result.rowCount === 0) throw new HttpError(404, "Server not found");
  await Promise.all([
    invalidateServerPageCache(),
    invalidateCachedJson("overview:" + auth.organizationId, "alerts:" + auth.organizationId + ":all", "alerts:" + auth.organizationId + ":active", "alerts:" + auth.organizationId + ":resolved")
  ]);
  await publishDashboardRefresh(auth.organizationId);
  response.status(204).end();
});

app.post("/api/v1/ingest/:serverId",
  redisRateLimit("ingest-ip", 30_000, 60, (request) => request.ip || "unknown"),
  async (request, response) => {
    const data = metricInputSchema.parse(request.body);
    const serverId = z.string().parse(request.params.serverId);
    const token = request.header("x-agent-token") ?? "";
    const result = await pool.query<{ token_hash: string; enabled: boolean; organization_id: string }>(
      "SELECT token_hash, enabled, organization_id FROM servers WHERE id = $1",
      [serverId]
    );
    const server = result.rows[0];
    if (!server || !tokenHashMatches(token, server.token_hash)) throw new HttpError(401, "Invalid server ID or agent token");
    if (!server.enabled) throw new HttpError(403, "Server monitoring is paused");
    await consumeRateLimit("agent", serverId, 120, 60);
    await saveMetric(serverId, data, server.organization_id);
    response.status(202).json({ status: "accepted" });
  }
);

adminRouter.get("/metrics", async (request, response) => {
  const auth = authContext(request);
  const range = metricsRangeSchema.parse(request.query.range ?? "1h");
  const serverId = typeof request.query.server_id === "string"
    ? z.string().min(1).max(100).parse(request.query.server_id)
    : undefined;
  const configByRange = {
    "1h": ["10 seconds", "1 hour"],
    "6h": ["1 minute", "6 hours"],
    "24h": ["5 minutes", "24 hours"],
    "7d": ["30 minutes", "7 days"]
  } as const;
  const [bucket, lookback] = configByRange[range];
  const cacheKey = "metrics:" + auth.organizationId + ":" + range + ":" + (serverId ?? "fleet");
  const data = await cachedJson(cacheKey, 5, async () => {
    if (serverId) {
      const rows = await pool.query(
        "SELECT date_bin($1::interval, m.recorded_at, '2000-01-01'::timestamptz) AS timestamp,\n" +
        "avg(m.cpu)::float8 AS cpu, avg(m.memory)::float8 AS memory, avg(m.disk)::float8 AS disk\n" +
        "FROM metrics m JOIN servers s ON s.id = m.server_id\n" +
        "WHERE s.organization_id = $2 AND m.server_id = $3 AND m.recorded_at >= now() - $4::interval\n" +
        "GROUP BY 1 ORDER BY 1",
        [bucket, auth.organizationId, serverId, lookback]
      );
      return { server_id: serverId, points: rows.rows.map((row) => ({ ...row, timestamp: row.timestamp })) };
    }
    const rows = await pool.query(
        "SELECT date_bin($1::interval, m.recorded_at, '2000-01-01'::timestamptz) AS timestamp,\n" +
        "avg(m.cpu)::float8 AS cpu, avg(m.memory)::float8 AS memory, avg(m.disk)::float8 AS disk\n" +
        "FROM metrics m JOIN servers s ON s.id = m.server_id\n" +
        "WHERE s.organization_id = $2 AND m.recorded_at >= now() - $3::interval\n" +
      "GROUP BY 1 ORDER BY 1",
      [bucket, auth.organizationId, lookback]
    );
    return { series: { fleet: rows.rows.map((row) => ({ ...row, timestamp: row.timestamp })) } };
  });
  response.json(data);
});

adminRouter.get("/alerts", async (request, response) => {
  const auth = authContext(request);
  const status = alertStatusSchema.parse(request.query.status ?? "active");
  const statusFilter = status === "active" ? "AND a.status IN ('open', 'acknowledged')" : status === "resolved" ? "AND a.status = 'resolved'" : "";
  const alerts = await cachedJson("alerts:" + auth.organizationId + ":" + status, 3, async () => {
    const result = await pool.query(
      "SELECT a.id, a.server_id, a.metric, a.value, a.threshold, a.severity, a.status, a.created_at,\n" +
      "a.acknowledged_at, a.resolved_at, s.name AS server_name, s.hostname\n" +
      "FROM alerts a JOIN servers s ON s.id = a.server_id WHERE s.organization_id = $1 " + statusFilter +
      " ORDER BY a.created_at DESC LIMIT 200"
      , [auth.organizationId]
    );
    return result.rows.map((row) => ({ ...row, value: Number(row.value), threshold: Number(row.threshold) }));
  });
  response.json(alerts);
});

adminRouter.post("/alerts/:alertId/ack", requireRole("owner", "admin"), async (request, response) => {
  const auth = authContext(request);
  const result = await pool.query(
    "UPDATE alerts a SET status = 'acknowledged', acknowledged_at = now()\n" +
    "FROM servers s WHERE a.server_id = s.id AND s.organization_id = $2 AND a.id = $1 AND a.status = 'open' RETURNING a.status",
    [request.params.alertId, auth.organizationId]
  );
  if (result.rowCount === 0) {
    const existing = await pool.query<{ status: string }>(
      "SELECT a.status FROM alerts a JOIN servers s ON s.id = a.server_id WHERE a.id = $1 AND s.organization_id = $2",
      [request.params.alertId, auth.organizationId]
    );
    if (existing.rowCount === 0) throw new HttpError(404, "Alert not found");
    response.json({ status: existing.rows[0]?.status });
    return;
  }
  await invalidateCachedJson(
    "alerts:" + auth.organizationId + ":all",
    "alerts:" + auth.organizationId + ":active",
    "overview:" + auth.organizationId
  );
  await publishDashboardRefresh(auth.organizationId);
  response.json({ status: "acknowledged" });
});

adminRouter.get("/settings", async (request, response) => {
  const auth = authContext(request);
  const thresholds = await getThresholds(auth.organizationId).catch(async () => {
    const result = await pool.query("SELECT key, value FROM settings WHERE organization_id = $1", [auth.organizationId]);
    const values: Record<keyof typeof defaultThresholds, number> = { ...defaultThresholds };
    for (const row of result.rows) values[row.key as keyof typeof values] = Number(row.value);
    return values;
  });
  response.json({
    thresholds,
    demo_enabled: config.demoEnabled,
    refresh_seconds: 30,
    ai_enabled: config.aiEnabled,
    ai_model: config.openAiModel
  });
});

adminRouter.put("/settings/thresholds", requireRole("owner", "admin"), async (request, response) => {
  const auth = authContext(request);
  const thresholds = thresholdsSchema.parse(request.body);
  await pool.query(
    "INSERT INTO settings (organization_id, key, value) VALUES\n" +
    "($1, 'cpu', $2), ($1, 'memory', $3), ($1, 'disk', $4)\n" +
    "ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value",
    [auth.organizationId, thresholds.cpu, thresholds.memory, thresholds.disk]
  );
  await Promise.all([
    redis.del("pulseops:thresholds:" + auth.organizationId).catch((error: unknown) => logger.warn({ err: error }, "Threshold cache invalidation failed")),
    invalidateCachedJson("overview:" + auth.organizationId)
  ]);
  await publishDashboardRefresh(auth.organizationId);
  response.json({ thresholds });
});

adminRouter.post("/ai/suggestions",
  redisRateLimit("ai-user", 2, 30, (request) => authContext(request).userId),
  async (request, response) => {
    const auth = authContext(request);
    response.json({
      model: config.openAiModel,
      generated_at: new Date().toISOString(),
      suggestions: await generateFleetSuggestions(auth.organizationId)
    });
  }
);

adminRouter.get("/overview", async (request, response) => {
  const auth = authContext(request);
  const thresholds = await getThresholds(auth.organizationId);
  const overview = await cachedJson("overview:" + auth.organizationId, 3, async () => {
    const [summaryResult, alertResult, serverResult] = await Promise.all([
      pool.query(
        "SELECT count(*)::int AS total_servers,\n" +
        "count(*) FILTER (WHERE s.enabled AND s.last_seen >= now() - interval '30 seconds')::int AS online_servers,\n" +
        "count(*) FILTER (WHERE s.enabled AND s.last_seen >= now() - interval '30 seconds' AND\n" +
        "  (COALESCE(m.cpu, 0) >= $1 OR COALESCE(m.memory, 0) >= $2 OR COALESCE(m.disk, 0) >= $3))::int AS warning_servers,\n" +
        "COALESCE(round(avg(m.cpu)::numeric, 1), 0)::float8 AS avg_cpu,\n" +
        "COALESCE(round(avg(m.memory)::numeric, 1), 0)::float8 AS avg_memory\n" +
        "FROM servers s LEFT JOIN LATERAL (\n" +
        "  SELECT cpu, memory, disk FROM metrics WHERE server_id = s.id ORDER BY recorded_at DESC LIMIT 1\n" +
        ") m ON true WHERE s.organization_id = $4",
        [thresholds.cpu, thresholds.memory, thresholds.disk, auth.organizationId]
      ),
      pool.query<{ count: string }>(
        "SELECT count(*) AS count FROM alerts a JOIN servers s ON s.id = a.server_id WHERE s.organization_id = $1 AND a.status IN ('open', 'acknowledged')",
        [auth.organizationId]
      ),
      pool.query<ServerDbRow>(
        "SELECT s.id, s.name, s.hostname, s.region, s.enabled, s.is_demo, s.last_seen,\n" +
        "m.cpu, m.memory, m.disk, m.recorded_at\n" +
        "FROM servers s LEFT JOIN LATERAL (\n" +
        "  SELECT cpu, memory, disk, recorded_at FROM metrics\n" +
        "  WHERE server_id = s.id ORDER BY recorded_at DESC LIMIT 1\n" +
        ") m ON true WHERE s.organization_id = $1 ORDER BY lower(s.name), s.id LIMIT 5",
        [auth.organizationId]
      )
    ]);
    const summary = summaryResult.rows[0];
    const total = Number(summary?.total_servers ?? 0);
    const online = Number(summary?.online_servers ?? 0);
    return {
      total_servers: total,
      online_servers: online,
      offline_servers: total - online,
      warning_servers: Number(summary?.warning_servers ?? 0),
      active_alerts: Number(alertResult.rows[0]?.count ?? 0),
      avg_cpu: Number(summary?.avg_cpu ?? 0),
      avg_memory: Number(summary?.avg_memory ?? 0),
      servers: serverResult.rows.map(serverDto)
    };
  });
  response.json(overview);
});

app.use("/api", authRouter);
app.use("/api", adminRouter);
app.use("/api", (_request, _response, next) => next(new HttpError(404, "API endpoint not found")));
app.use(errorHandler);

export async function initializeAppDependencies(): Promise<void> {
  await startEventSubscriber();
}

export { app, registry };
