import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { config } from "./config.js";
import { logger } from "./logger.js";

const maintenancePool = new Pool({
  connectionString: config.migrationDatabaseUrl,
  max: 1,
  connectionTimeoutMillis: 5_000,
  application_name: "pulseops-maintenance",
  ssl: config.databaseSsl ? { rejectUnauthorized: true } : undefined
});
const shutdown = new AbortController();

async function maintainPartitions(): Promise<void> {
  const client = await maintenancePool.connect();
  let locked = false;
  try {
    const lock = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(81025, 2) AS locked");
    locked = lock.rows[0]?.locked === true;
    if (!locked) return;
    await client.query("SELECT pulseops_maintain_metric_partitions()");
    await client.query("DELETE FROM user_sessions WHERE expires_at < now()");
    await client.query("DELETE FROM audit_events WHERE created_at < now() - interval '365 days'");
    logger.info("Metric partitions and retention are current");
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock(81025, 2)").catch(() => undefined);
    client.release();
  }
}

process.on("SIGTERM", () => shutdown.abort());
process.on("SIGINT", () => shutdown.abort());

try {
  while (!shutdown.signal.aborted) {
    await maintainPartitions().catch((error) => logger.error({ err: error }, "Metric partition maintenance failed"));
    try {
      await delay(60 * 60 * 1000, undefined, { signal: shutdown.signal });
    } catch {
      if (!shutdown.signal.aborted) throw new Error("Partition maintenance timer failed");
    }
  }
} finally {
  await maintenancePool.end();
}
