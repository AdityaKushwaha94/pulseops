import { createHash } from "node:crypto";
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
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), checksum char(64))"
    );
    await client.query("ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum char(64)");
    const applied = await client.query<{ name: string; checksum: string | null }>("SELECT name, checksum FROM schema_migrations");
    const known = new Map(applied.rows.map((row) => [row.name, row.checksum?.trim() || null]));
    const files = (await readdir(migrationsPath)).filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
    const available = new Set(files);
    const missing = [...known.keys()].filter((name) => !available.has(name));
    if (missing.length > 0) {
      throw new Error("Applied migration file(s) are missing from this release: " + missing.join(", "));
    }
    for (const name of files) {
      const sql = await readFile(join(migrationsPath, name), "utf8");
      const normalizedSql = sql.replace(/\r\n/g, "\n");
      const checksum = createHash("sha256").update(normalizedSql, "utf8").digest("hex");
      if (known.has(name)) {
        const previousChecksum = known.get(name);
        if (previousChecksum && previousChecksum !== checksum) {
          throw new Error(`Applied migration ${name} was modified. Add a new forward migration instead of editing this file.`);
        }
        if (!previousChecksum) {
          await client.query("UPDATE schema_migrations SET checksum = $2 WHERE name = $1 AND checksum IS NULL", [name, checksum]);
          logger.warn({ migration: name }, "Recorded a checksum for a migration applied before checksum tracking");
        }
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [name, checksum]);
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
