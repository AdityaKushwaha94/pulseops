import { randomUUID } from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";
import type { z } from "zod";
import { defaultThresholds } from "../config.js";
import { inTransaction, pool } from "../db.js";
import { redis } from "../redis.js";
import { metricInputSchema } from "../schemas.js";
import { publishDashboardRefresh } from "./events.js";
import { invalidateCachedJson } from "./cache.js";

type MetricInput = z.infer<typeof metricInputSchema>;
type Thresholds = { cpu: number; memory: number; disk: number };
type ThresholdRow = QueryResultRow & { key: keyof Thresholds; value: number | string };

export async function getThresholds(): Promise<Thresholds> {
  const key = "pulseops:thresholds";
  const cached = await redis.get(key);
  if (cached) return JSON.parse(cached) as Thresholds;
  const result = await pool.query<ThresholdRow>("SELECT key, value FROM settings");
  const values: Thresholds = { ...defaultThresholds };
  for (const row of result.rows) values[row.key] = Number(row.value);
  await redis.set(key, JSON.stringify(values), { EX: 10 });
  return values;
}

async function evaluateThresholds(client: PoolClient, serverId: string, data: MetricInput, thresholds: Thresholds, recordedAt: Date): Promise<boolean> {
  let changed = false;
  const checks: Array<[keyof Thresholds, number]> = [
    ["cpu", data.cpu_percent],
    ["memory", data.memory_percent],
    ["disk", data.disk_percent]
  ];
  for (const [metric, value] of checks) {
    const threshold = thresholds[metric];
    if (value >= threshold) {
      const severity = value >= Math.min(99, threshold + 10) ? "critical" : "warning";
      const active = await client.query(
        "SELECT id FROM alerts WHERE server_id = $1 AND metric = $2 AND status IN ('open', 'acknowledged') LIMIT 1",
        [serverId, metric]
      );
      if (active.rowCount) {
        await client.query(
          "UPDATE alerts SET value = $2, threshold = $3, severity = $4 WHERE server_id = $1 AND metric = $5 AND status IN ('open', 'acknowledged')",
          [serverId, value, threshold, severity, metric]
        );
      } else {
        const inserted = await client.query(
          "INSERT INTO alerts (id, server_id, metric, value, threshold, severity, status, created_at)\n" +
          "VALUES ($1, $2, $3, $4, $5, $6, 'open', $7)\n" +
          "ON CONFLICT (server_id, metric) WHERE status IN ('open', 'acknowledged') DO NOTHING\n" +
          "RETURNING id",
          [randomUUID(), serverId, metric, value, threshold, severity, recordedAt]
        );
        changed ||= (inserted.rowCount ?? 0) > 0;
      }
    } else {
      const resolved = await client.query(
        "UPDATE alerts SET status = 'resolved', resolved_at = $3\n" +
        "WHERE server_id = $1 AND metric = $2 AND status IN ('open', 'acknowledged') RETURNING id",
        [serverId, metric, recordedAt]
      );
      changed ||= (resolved.rowCount ?? 0) > 0;
    }
  }
  return changed;
}

export async function saveMetric(serverId: string, data: MetricInput): Promise<void> {
  const thresholds = await getThresholds();
  const alertChanged = await inTransaction(async (client) => {
    const inserted = await client.query<{ recorded_at: Date }>(
      "INSERT INTO metrics\n" +
      "(server_id, recorded_at, cpu, memory, disk, memory_total_gb, disk_total_gb, load_1m, uptime_seconds)\n" +
      "VALUES ($1, now(), $2, $3, $4, $5, $6, $7, $8)\n" +
      "RETURNING recorded_at",
      [
        serverId,
        data.cpu_percent,
        data.memory_percent,
        data.disk_percent,
        data.memory_total_bytes / (1024 ** 3),
        data.disk_total_bytes / (1024 ** 3),
        data.load_1m,
        data.uptime_seconds
      ]
    );
    const recordedAt = inserted.rows[0]?.recorded_at ?? new Date();
    await client.query("UPDATE servers SET last_seen = $2 WHERE id = $1", [serverId, recordedAt]);
    return evaluateThresholds(client, serverId, data, thresholds, recordedAt);
  });
  if (alertChanged) {
    await invalidateCachedJson("overview", "alerts:all", "alerts:active");
    await publishDashboardRefresh();
  }
}
