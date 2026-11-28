import { z } from "zod";

export const serverInputSchema = z.object({
  name: z.string().trim().min(2).max(80),
  hostname: z.string().trim().min(2).max(253),
  region: z.string().trim().min(2).max(80).default("Unassigned")
}).strict();

export const metricInputSchema = z.object({
  cpu_percent: z.number().finite().min(0).max(100),
  memory_percent: z.number().finite().min(0).max(100),
  disk_percent: z.number().finite().min(0).max(100),
  memory_total_bytes: z.number().int().nonnegative().default(0),
  disk_total_bytes: z.number().int().nonnegative().default(0),
  load_1m: z.number().finite().nonnegative().default(0),
  uptime_seconds: z.number().int().nonnegative().default(0)
}).strict();

export const thresholdsSchema = z.object({
  cpu: z.number().finite().min(1).max(100),
  memory: z.number().finite().min(1).max(100),
  disk: z.number().finite().min(1).max(100)
}).strict();

export const metricsRangeSchema = z.enum(["1h", "6h", "24h", "7d"]);
export const alertStatusSchema = z.enum(["active", "all", "resolved"]);
