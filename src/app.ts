import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import compression from "compression";
import express, { type Request, type RequestHandler, type Response } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { collectDefaultMetrics, Counter, Registry } from "@prometheus-io/client";
import { z } from "zod";
import { generateFleetSuggestions } from "./ai.js";
import { config, defaultThresholds } from "./config.js";
import { pool } from "./db.js";
import { errorHandler, HttpError } from "./errors.js";
import { logger } from "./logger.js";
import { redis } from "./redis.js";
import {
  alertStatusSchema,
  metricInputSchema,
  metricsRangeSchema,
  serverInputSchema,
  thresholdsSchema
} from "./schemas.js";
import { hashAgentToken, requireAdmin, tokenHashMatches } from "./security.js";
import { getThresholds, saveMetric } from "./services/metrics.js";
import { cachedJson, invalidateCachedJson } from "./services/cache.js";
import { invalidateServerPageCache } from "./services/cache.js";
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
  genReqId: (request) => request.headers["x-request-id"]?.toString().slice(0, 100) || randomUUID(),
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
  return async (request, _response, next) => {
    try {
      await consumeRateLimit(bucket, identity(request), limit, windowSeconds);
      next();
    } catch (error) {
      next(error);
    }
  };
}

const adminRouter = express.Router();
adminRouter.use(requireAdmin);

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
app.get("/metrics", requireAdmin, async (_request, response) => {
  response.setHeader("Content-Type", registry.contentType);
  response.send(await registry.metrics());
});

app.get("/api/events", requireAdmin, eventsHandler);

adminRouter.get("/servers", async (request, response) => {
  const query = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
    q: z.string().trim().max(80).default("")
  }).parse(request.query);
  const version = await redis.get("pulseops:server-page-version") ?? "0";
  const search = query.q.toLowerCase();
  const page = await cachedJson("server-page:" + version + ":" + query.limit + ":" + query.offset + ":" + search, 2, async () => {
    const filter = search ? "WHERE s.name ILIKE $1 OR s.hostname ILIKE $1 OR s.region ILIKE $1" : "";
    const values = search ? ["%" + search + "%", query.limit, query.offset] : [query.limit, query.offset];
    const countValues = search ? ["%" + search + "%"] : [];
    const [count, rows] = await Promise.all([
      pool.query<{ total: string }>("SELECT count(*) AS total FROM servers s " + filter, countValues),
      pool.query<ServerDbRow>(
        "SELECT s.id, s.name, s.hostname, s.region, s.enabled, s.is_demo, s.last_seen,\n" +
        "m.cpu, m.memory, m.disk, m.memory_total_gb, m.disk_total_gb, m.load_1m, m.uptime_seconds, m.recorded_at\n" +
        "FROM servers s LEFT JOIN LATERAL (\n" +
        "  SELECT cpu, memory, disk, memory_total_gb, disk_total_gb, load_1m, uptime_seconds, recorded_at\n" +
        "  FROM metrics WHERE server_id = s.id ORDER BY recorded_at DESC LIMIT 1\n" +
        ") m ON true " + filter + " ORDER BY lower(s.name), s.id LIMIT $" + (search ? "2" : "1") + " OFFSET $" + (search ? "3" : "2"),
        values
      )
    ]);
    return { items: rows.rows.map(serverDto), total: Number(count.rows[0]?.total ?? 0), limit: query.limit, offset: query.offset };
  });
  response.json(page);
});

adminRouter.post("/servers", async (request, response) => {
  const input = serverInputSchema.parse(request.body);
  const id = randomUUID();
  const agentToken = randomBytes(32).toString("base64url");
  await pool.query(
    "INSERT INTO servers (id, name, hostname, region, token_hash) VALUES ($1, $2, $3, $4, $5)",
    [id, input.name, input.hostname, input.region, hashAgentToken(agentToken)]
  );
  await Promise.all([invalidateServerPageCache(), invalidateCachedJson("overview")]);
  await publishDashboardRefresh();
  response.status(201).json({ id, ...input, agent_token: agentToken });
});

adminRouter.put("/servers/:serverId", async (request, response) => {
  const input = serverInputSchema.parse(request.body);
  const serverId = z.string().parse(request.params.serverId);
  const result = await pool.query(
    "UPDATE servers SET name = $2, hostname = $3, region = $4 WHERE id = $1 RETURNING id",
    [serverId, input.name, input.hostname, input.region]
  );
  if (result.rowCount === 0) throw new HttpError(404, "Server not found");
  await Promise.all([invalidateServerPageCache(), invalidateCachedJson("overview")]);
  await publishDashboardRefresh();
  response.json({ id: serverId, ...input });
});

adminRouter.delete("/servers/:serverId", async (request, response) => {
  const serverId = z.string().parse(request.params.serverId);
  const result = await pool.query("DELETE FROM servers WHERE id = $1 RETURNING id", [serverId]);
  if (result.rowCount === 0) throw new HttpError(404, "Server not found");
  await Promise.all([
    invalidateServerPageCache(),
    invalidateCachedJson("overview", "alerts:all", "alerts:active", "alerts:resolved")
  ]);
  await publishDashboardRefresh();
  response.status(204).end();
});

app.post("/api/v1/ingest/:serverId",
  redisRateLimit("ingest-ip", 30_000, 60, (request) => request.ip || "unknown"),
  async (request, response) => {
    const data = metricInputSchema.parse(request.body);
    const serverId = z.string().parse(request.params.serverId);
    const token = request.header("x-agent-token") ?? "";
    const result = await pool.query<{ token_hash: string; enabled: boolean }>(
      "SELECT token_hash, enabled FROM servers WHERE id = $1",
      [serverId]
    );
    const server = result.rows[0];
    if (!server || !tokenHashMatches(token, server.token_hash)) throw new HttpError(401, "Invalid server ID or agent token");
    if (!server.enabled) throw new HttpError(403, "Server monitoring is paused");
    await consumeRateLimit("agent", serverId, 120, 60);
    await saveMetric(serverId, data);
    response.status(202).json({ status: "accepted" });
  }
);

adminRouter.get("/metrics", async (request, response) => {
  const range = metricsRangeSchema.parse(request.query.range ?? "1h");
  const serverId = typeof request.query.server_id === "string" ? request.query.server_id : undefined;
  const configByRange = {
    "1h": ["10 seconds", "1 hour"],
    "6h": ["1 minute", "6 hours"],
    "24h": ["5 minutes", "24 hours"],
    "7d": ["30 minutes", "7 days"]
  } as const;
  const [bucket, lookback] = configByRange[range];
  const cacheKey = "metrics:" + range + ":" + (serverId ?? "fleet");
  const data = await cachedJson(cacheKey, 5, async () => {
    if (serverId) {
      const rows = await pool.query(
        "SELECT date_bin($1::interval, recorded_at, '2000-01-01'::timestamptz) AS timestamp,\n" +
        "avg(cpu)::float8 AS cpu, avg(memory)::float8 AS memory, avg(disk)::float8 AS disk\n" +
        "FROM metrics WHERE server_id = $2 AND recorded_at >= now() - $3::interval\n" +
        "GROUP BY 1 ORDER BY 1",
        [bucket, serverId, lookback]
      );
      return { server_id: serverId, points: rows.rows.map((row) => ({ ...row, timestamp: row.timestamp })) };
    }
    const rows = await pool.query(
      "SELECT date_bin($1::interval, recorded_at, '2000-01-01'::timestamptz) AS timestamp,\n" +
      "avg(cpu)::float8 AS cpu, avg(memory)::float8 AS memory, avg(disk)::float8 AS disk\n" +
      "FROM metrics WHERE recorded_at >= now() - $2::interval\n" +
      "GROUP BY 1 ORDER BY 1",
      [bucket, lookback]
    );
    return { series: { fleet: rows.rows.map((row) => ({ ...row, timestamp: row.timestamp })) } };
  });
  response.json(data);
});

adminRouter.get("/alerts", async (request, response) => {
  const status = alertStatusSchema.parse(request.query.status ?? "active");
  const where = status === "active" ? "WHERE a.status IN ('open', 'acknowledged')" : status === "resolved" ? "WHERE a.status = 'resolved'" : "";
  const alerts = await cachedJson("alerts:" + status, 3, async () => {
    const result = await pool.query(
      "SELECT a.id, a.server_id, a.metric, a.value, a.threshold, a.severity, a.status, a.created_at,\n" +
      "a.acknowledged_at, a.resolved_at, s.name AS server_name, s.hostname\n" +
      "FROM alerts a JOIN servers s ON s.id = a.server_id " + where +
      " ORDER BY a.created_at DESC LIMIT 200"
    );
    return result.rows.map((row) => ({ ...row, value: Number(row.value), threshold: Number(row.threshold) }));
  });
  response.json(alerts);
});

adminRouter.post("/alerts/:alertId/ack", async (request, response) => {
  const result = await pool.query(
    "UPDATE alerts SET status = 'acknowledged', acknowledged_at = now()\n" +
    "WHERE id = $1 AND status = 'open' RETURNING status",
    [request.params.alertId]
  );
  if (result.rowCount === 0) {
    const existing = await pool.query<{ status: string }>("SELECT status FROM alerts WHERE id = $1", [request.params.alertId]);
    if (existing.rowCount === 0) throw new HttpError(404, "Alert not found");
    response.json({ status: existing.rows[0]?.status });
    return;
  }
  await invalidateCachedJson("alerts:all", "alerts:active", "overview");
  await publishDashboardRefresh();
  response.json({ status: "acknowledged" });
});

adminRouter.get("/settings", async (_request, response) => {
  const thresholds = await getThresholds().catch(async () => {
    const result = await pool.query("SELECT key, value FROM settings");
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

adminRouter.put("/settings/thresholds", async (request, response) => {
  const thresholds = thresholdsSchema.parse(request.body);
  await pool.query(
    "INSERT INTO settings (key, value) VALUES\n" +
    "('cpu', $1), ('memory', $2), ('disk', $3)\n" +
    "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [thresholds.cpu, thresholds.memory, thresholds.disk]
  );
  await redis.del("pulseops:thresholds").catch((error: unknown) => logger.warn({ err: error }, "Threshold cache invalidation failed"));
  await publishDashboardRefresh();
  response.json({ thresholds });
});

adminRouter.post("/ai/suggestions",
  redisRateLimit("ai", 2, 30, (request) => request.ip || "unknown"),
  async (_request, response) => {
    response.json({
      model: config.openAiModel,
      generated_at: new Date().toISOString(),
      suggestions: await generateFleetSuggestions()
    });
  }
);

adminRouter.get("/overview", async (_request, response) => {
  const overview = await cachedJson("overview", 3, async () => {
    const [summaryResult, alertResult, serverResult] = await Promise.all([
      pool.query(
        "SELECT count(*)::int AS total_servers,\n" +
        "count(*) FILTER (WHERE s.enabled AND s.last_seen >= now() - interval '30 seconds')::int AS online_servers,\n" +
        "count(*) FILTER (WHERE s.enabled AND s.last_seen >= now() - interval '30 seconds' AND\n" +
        "  GREATEST(COALESCE(m.cpu, 0), COALESCE(m.memory, 0), COALESCE(m.disk, 0)) >= 85)::int AS warning_servers,\n" +
        "COALESCE(round(avg(m.cpu)::numeric, 1), 0)::float8 AS avg_cpu,\n" +
        "COALESCE(round(avg(m.memory)::numeric, 1), 0)::float8 AS avg_memory\n" +
        "FROM servers s LEFT JOIN LATERAL (\n" +
        "  SELECT cpu, memory, disk FROM metrics WHERE server_id = s.id ORDER BY recorded_at DESC LIMIT 1\n" +
        ") m ON true"
      ),
      pool.query<{ count: string }>("SELECT count(*) AS count FROM alerts WHERE status IN ('open', 'acknowledged')"),
      pool.query<ServerDbRow>(
        "SELECT s.id, s.name, s.hostname, s.region, s.enabled, s.is_demo, s.last_seen,\n" +
        "m.cpu, m.memory, m.disk, m.recorded_at\n" +
        "FROM servers s LEFT JOIN LATERAL (\n" +
        "  SELECT cpu, memory, disk, recorded_at FROM metrics\n" +
        "  WHERE server_id = s.id ORDER BY recorded_at DESC LIMIT 1\n" +
        ") m ON true ORDER BY lower(s.name), s.id LIMIT 5"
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

app.use("/api", adminRouter);
app.use("/api", (_request, _response, next) => next(new HttpError(404, "API endpoint not found")));
app.use(errorHandler);

export async function initializeAppDependencies(): Promise<void> {
  await startEventSubscriber();
}

export { app, registry };
