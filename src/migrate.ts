import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import { config } from "./config.js";
import { logger } from "./logger.js";

const migrationsPath = join(process.cwd(), "migrations");
const migrationPool = new Pool({
  connectionString: config.migrationDatabaseUrl,
  max: 1,
  connectionTimeoutMillis: 5_000,
  application_name: "pulseops-migrations",
  ssl: config.databaseSsl ? { rejectUnauthorized: true } : undefined
});

async function migrate(): Promise<void> {
  const client = await migrationPool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(81025, 1)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
    );
    const applied = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const known = new Set(applied.rows.map((row) => row.name));
    const files = (await readdir(migrationsPath)).filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
    for (const name of files) {
      if (known.has(name)) continue;
      const sql = await readFile(join(migrationsPath, name), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      logger.info({ migration: name }, "Applied database migration");
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(81025, 1)").catch(() => undefined);
    client.release();
  }
}

try {
  await migrate();
} catch (error) {
  logger.fatal({ err: error }, "Database migration failed");
  process.exitCode = 1;
} finally {
  await migrationPool.end();
}
