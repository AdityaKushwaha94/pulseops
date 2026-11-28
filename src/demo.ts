import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PoolClient } from "pg";
import { inTransaction, pool } from "./db.js";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { redis, connectRedis } from "./redis.js";
import { hashAgentToken } from "./security.js";
import { metricInputSchema } from "./schemas.js";
import { saveMetric } from "./services/metrics.js";

const nodes = [
  { id: "edge-01", name: "Edge Gateway 01", hostname: "edge-01.pulse.local", region: "US East", cpu: 35, memory: 54, disk: 42 },
  { id: "api-01", name: "API Node 01", hostname: "api-01.pulse.local", region: "US East", cpu: 63, memory: 71, disk: 61 },
  { id: "db-01", name: "Primary Database", hostname: "db-01.pulse.local", region: "EU West", cpu: 48, memory: 82, disk: 74 },
  { id: "worker-02", name: "Worker Node 02", hostname: "worker-02.pulse.local", region: "AP South", cpu: 76, memory: 64, disk: 39 }
] as const;

const shutdown = new AbortController();
let lockClient: PoolClient | undefined;
process.on("SIGTERM", () => shutdown.abort());
process.on("SIGINT", () => shutdown.abort());

async function seedDemoFleet(): Promise<void> {
  await inTransaction(async (client) => {
    for (const node of nodes) {
      await client.query(
        "INSERT INTO servers (id, name, hostname, region, token_hash, is_demo, created_at, last_seen, organization_id)\n" +
        "VALUES ($1, $2, $3, $4, $5, true, now(), now(), 'default') ON CONFLICT (id) DO NOTHING",
        [node.id, node.name, node.hostname, node.region, hashAgentToken(randomBytes(32).toString("base64url"))]
      );
      const hasMetrics = await client.query("SELECT 1 FROM metrics WHERE server_id = $1 LIMIT 1", [node.id]);
      if (hasMetrics.rowCount) continue;
      for (let index = 0; index < 48; index += 1) {
        const phase = (index / 48) * Math.PI * 2;
        const recordedAt = new Date(Date.now() - (47 - index) * 30 * 60 * 1000);
        const cpu = Math.max(2, Math.min(98, node.cpu + Math.sin(phase) * 15 + Math.sin(phase * 3) * 5));
        const memory = Math.max(5, Math.min(98, node.memory + Math.sin(phase - 0.8) * 6));
        const disk = Math.max(5, Math.min(98, node.disk + Math.sin(phase / 6) * 1.7));
        await client.query(
          "INSERT INTO metrics (server_id, recorded_at, cpu, memory, disk, memory_total_gb, disk_total_gb, load_1m, uptime_seconds)\n" +
          "VALUES ($1, $2, $3, $4, $5, $6, 200, $7, $8)",
          [node.id, recordedAt, cpu, memory, disk, node.id === "db-01" ? 16 : 8, Number((node.cpu / 100 * 8).toFixed(2)), 10_000_000 + index * 1800]
        );
      }
    }
  });
}

async function writeDemoReadings(): Promise<void> {
  const enabled = await pool.query<{ id: string }>("SELECT id FROM servers WHERE is_demo AND enabled AND organization_id = 'default'");
  const byId = new Set(enabled.rows.map((row) => row.id));
  const phase = Date.now() / 12_000;
  for (const [index, node] of nodes.entries()) {
    if (!byId.has(node.id)) continue;
    const input = metricInputSchema.parse({
      cpu_percent: Math.max(2, Math.min(98, node.cpu + Math.sin(phase + index) * 14)),
      memory_percent: Math.max(5, Math.min(98, node.memory + Math.sin(phase + index - 0.8) * 6)),
      disk_percent: Math.max(5, Math.min(98, node.disk + Math.sin(phase / 6 + index) * 1.7)),
      memory_total_bytes: (node.id === "db-01" ? 16 : 8) * 1024 ** 3,
      disk_total_bytes: 200 * 1024 ** 3,
      load_1m: Number((node.cpu / 100 * 8).toFixed(2)),
      uptime_seconds: 10_000_000 + Math.floor(process.uptime())
    });
    await saveMetric(node.id, input, "default");
  }
}

async function run(): Promise<void> {
  if (!config.demoEnabled) {
    logger.info("Demo fleet is disabled");
    return;
  }
  await Promise.all([pool.query("SELECT 1"), connectRedis()]);
  lockClient = await pool.connect();
  const lock = await lockClient.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(81025, 4) AS locked");
  if (!lock.rows[0]?.locked) throw new Error("Another PulseOps demo worker already holds the leader lock");
  await seedDemoFleet();
  logger.info("Demo fleet seeded; simulated readings start every five seconds");
  while (!shutdown.signal.aborted) {
    await writeDemoReadings().catch((error: unknown) => logger.warn({ err: error }, "Demo telemetry update failed"));
    try {
      await delay(5_000, undefined, { signal: shutdown.signal });
    } catch {
      if (!shutdown.signal.aborted) throw new Error("Demo telemetry timer failed");
    }
  }
}

try {
  await run();
} catch (error) {
  logger.fatal({ err: error }, "Demo worker failed");
  process.exitCode = 1;
} finally {
  lockClient?.release();
  await Promise.allSettled([pool.end(), redis.isOpen ? redis.quit() : Promise.resolve()]);
}
