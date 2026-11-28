import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8000),
  DATABASE_URL: z.string().url().default("postgres://pulseops:pulseops@localhost:5432/pulseops"),
  MIGRATION_DATABASE_URL: z.string().url().optional(),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),
  DB_POOL_MAX: z.coerce.number().int().min(2).max(100).default(20),
  DB_SSL: z.enum(["0", "1"]).default("0"),
  TRUST_PROXY: z.enum(["0", "1"]).default("0"),
  PULSEOPS_BOOTSTRAP_EMAIL: z.string().email().or(z.literal("")).default(""),
  PULSEOPS_BOOTSTRAP_PASSWORD: z.string().max(1024).default(""),
  PULSEOPS_DEMO: z.enum(["0", "1"]).default("0"),
  PULSEOPS_AI_ENABLED: z.enum(["0", "1"]).default("0"),
  OPENAI_API_KEY: z.string().default(""),
  OPENAI_MODEL: z.string().min(1).default("gpt-6.2-astra"),
  OPENAI_TIMEOUT_SECONDS: z.coerce.number().positive().max(120).default(20)
});

const parsed = schema.parse(process.env);

export const config = {
  environment: parsed.NODE_ENV,
  isProduction: parsed.NODE_ENV === "production",
  port: parsed.PORT,
  databaseUrl: parsed.DATABASE_URL,
  migrationDatabaseUrl: parsed.MIGRATION_DATABASE_URL ?? parsed.DATABASE_URL,
  databaseSsl: parsed.DB_SSL === "1",
  databasePoolMax: parsed.DB_POOL_MAX,
  redisUrl: parsed.REDIS_URL,
  trustProxy: parsed.TRUST_PROXY === "1",
  bootstrapEmail: parsed.PULSEOPS_BOOTSTRAP_EMAIL.toLowerCase(),
  bootstrapPassword: parsed.PULSEOPS_BOOTSTRAP_PASSWORD,
  demoEnabled: parsed.PULSEOPS_DEMO === "1",
  aiEnabled: parsed.PULSEOPS_AI_ENABLED === "1" && parsed.OPENAI_API_KEY.length > 0,
  openAiApiKey: parsed.OPENAI_API_KEY,
  openAiModel: parsed.OPENAI_MODEL,
  openAiTimeoutMs: parsed.OPENAI_TIMEOUT_SECONDS * 1000
} as const;

export const defaultThresholds = { cpu: 85, memory: 90, disk: 90 } as const;

export function validateSecurityConfig(): void {
  const hasBootstrapEmail = config.bootstrapEmail.length > 0;
  const hasBootstrapPassword = config.bootstrapPassword.length > 0;
  if (hasBootstrapEmail !== hasBootstrapPassword) {
    throw new Error("Set both PULSEOPS_BOOTSTRAP_EMAIL and PULSEOPS_BOOTSTRAP_PASSWORD, or leave both unset after the first account is created.");
  }
  if (hasBootstrapPassword && config.bootstrapPassword.length < 14) {
    throw new Error("PULSEOPS_BOOTSTRAP_PASSWORD must contain at least 14 characters.");
  }
}
