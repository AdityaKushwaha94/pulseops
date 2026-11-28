import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { Pool, type PoolClient } from "pg";
import { config } from "./config.js";
import { logger } from "./logger.js";

type SqliteRow = Record<string, string | number | bigint | Uint8Array | null>;
const batchSize = 250;

function* chunks<T>(source: Iterable<T>, size = batchSize): Generator<T[]> {
  let batch: T[] = [];
  for (const item of source) {
    batch.push(item);
    if (batch.length === size) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

function valuesSql(rows: number, columns: number): string {
  let placeholder = 1;
  return Array.from({ length: rows }, () => {
    const row = Array.from({ length: columns }, () => "$" + placeholder++).join(", ");
    return "(" + row + ")";
  }).join(", ");
}

async function hashSourceFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function insertBatches(
  dbClient: PoolClient,
  statement: string,
  columns: number,
  rows: Iterable<SqliteRow>,
  mapRow: (row: SqliteRow) => unknown[]
): Promise<number> {
  let total = 0;
  for (const batch of chunks(rows)) {
    const values = batch.flatMap(mapRow);
    await dbClient.query(statement.replace("__VALUES__", valuesSql(batch.length, columns)), values);
    total += batch.length;
    if (total > 0 && total % 10_000 === 0) logger.info({ importedRows: total }, "SQLite import is progressing");
  }
  return total;
}

function sqliteRows(database: DatabaseSync, sql: string, ...parameters: (string | number | bigint | null)[]): Iterable<SqliteRow> {
  const statement: StatementSync = database.prepare(sql);
  return statement.iterate(...parameters) as Iterable<SqliteRow>;
}

function assertSchema(database: DatabaseSync): void {
  const names = new Set((database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as SqliteRow[]).map((row) => String(row.name)));
  for (const table of ["servers", "metrics", "alerts", "settings"]) {
    if (!names.has(table)) throw new Error("SQLite source is missing required table: " + table);
  }

  const requiredColumns: Record<string, string[]> = {
    servers: ["id", "name", "hostname", "region", "token_hash", "enabled", "is_demo", "created_at", "last_seen"],
    metrics: ["id", "server_id", "ts", "cpu", "memory", "disk", "memory_total", "disk_total", "load_1m", "uptime"],
    alerts: ["id", "server_id", "metric", "value", "threshold", "severity", "status", "created_at", "acknowledged_at"],
    settings: ["key", "value"]
  };
  for (const [table, required] of Object.entries(requiredColumns)) {
    const columns = new Set((database.prepare("PRAGMA table_info(" + table + ")").all() as SqliteRow[]).map((row) => String(row.name)));
    const missing = required.filter((column) => !columns.has(column));
    if (missing.length > 0) throw new Error("SQLite table " + table + " is missing columns: " + missing.join(", "));
  }

  const integrity = database.prepare("PRAGMA integrity_check").get() as SqliteRow | undefined;
  if (integrity?.integrity_check !== "ok") throw new Error("SQLite integrity check failed: " + String(integrity?.integrity_check ?? "no result"));
}

const sourcePath = resolve(process.argv[2] ?? "pulseops.db");
let sourceKey = "unavailable";
let sqlite: DatabaseSync | undefined;
let client: PoolClient | undefined;
const clientPool = new Pool({
  connectionString: config.migrationDatabaseUrl,
  max: 1,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 0,
  query_timeout: 0,
  application_name: "pulseops-sqlite-import",
  ssl: config.databaseSsl ? { rejectUnauthorized: true } : undefined
});

try {
  sqlite = new DatabaseSync(sourcePath, { readOnly: true });
  assertSchema(sqlite);
  sourceKey = await hashSourceFile(sourcePath);
  const retentionStart = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  const expiredMetrics = Number((sqlite.prepare(
    "SELECT count(*) AS total FROM metrics WHERE julianday(ts) < julianday(?)"
  ).get(retentionStart) as SqliteRow | undefined)?.total ?? 0);
  client = await clientPool.connect();
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(81025, 3)");
    const prior = await client.query("SELECT 1 FROM legacy_imports WHERE source_key = $1", [sourceKey]);
    if (prior.rowCount) {
      await client.query("ROLLBACK");
      logger.info({ sourceKey }, "This SQLite source was already imported");
    } else {
      const existing = await client.query<{ has_servers: boolean; has_metrics: boolean; has_alerts: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM servers) AS has_servers,\n" +
        "EXISTS (SELECT 1 FROM metrics LIMIT 1) AS has_metrics,\n" +
        "EXISTS (SELECT 1 FROM alerts) AS has_alerts"
      );
      const destination = existing.rows[0];
      if (destination?.has_servers || destination?.has_metrics || destination?.has_alerts) {
        throw new Error("PostgreSQL already contains fleet data. Import into a fresh database to avoid merging unrelated records.");
      }

      const servers = await insertBatches(
        client,
        "INSERT INTO servers (id, name, hostname, region, token_hash, enabled, is_demo, created_at, last_seen, organization_id) VALUES __VALUES__",
        10,
        sqliteRows(sqlite, "SELECT id, name, hostname, region, token_hash, enabled, is_demo, created_at, last_seen FROM servers ORDER BY id"),
        (row) => [row.id, row.name, row.hostname, row.region, row.token_hash, Boolean(row.enabled), Boolean(row.is_demo), row.created_at, row.last_seen, "default"]
      );
      const metrics = await insertBatches(
        client,
        "INSERT INTO metrics (id, server_id, recorded_at, cpu, memory, disk, memory_total_gb, disk_total_gb, load_1m, uptime_seconds) OVERRIDING SYSTEM VALUE VALUES __VALUES__ ON CONFLICT (recorded_at, id) DO NOTHING",
        10,
        sqliteRows(
          sqlite,
          "SELECT id, server_id, ts, cpu, memory, disk, memory_total, disk_total, load_1m, uptime FROM metrics WHERE julianday(ts) >= julianday(?) ORDER BY id",
          retentionStart
        ),
        (row) => [row.id, row.server_id, row.ts, row.cpu, row.memory, row.disk, row.memory_total, row.disk_total, row.load_1m, Math.floor(Number(row.uptime))]
      );
      const alerts = await insertBatches(
        client,
        "INSERT INTO alerts (id, server_id, metric, value, threshold, severity, status, created_at, acknowledged_at) VALUES __VALUES__",
        9,
        sqliteRows(sqlite, "SELECT id, server_id, metric, value, threshold, severity, status, created_at, acknowledged_at FROM alerts ORDER BY created_at, id"),
        (row) => [row.id, row.server_id, row.metric, row.value, row.threshold, row.severity, row.status, row.created_at, row.acknowledged_at]
      );
      const settings = await insertBatches(
        client,
        "INSERT INTO settings (organization_id, key, value) VALUES __VALUES__ ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value",
        3,
        sqliteRows(sqlite, "SELECT key, value FROM settings ORDER BY key"),
        (row) => ["default", row.key, Number(row.value)]
      );
      await client.query(
        "SELECT setval(pg_get_serial_sequence('metrics', 'id'), COALESCE((SELECT max(id) FROM metrics), 1), EXISTS (SELECT 1 FROM metrics))"
      );
      const counts = { servers, metrics, expired_metrics_omitted: expiredMetrics, alerts, settings };
      await client.query("INSERT INTO legacy_imports (source_key, counts) VALUES ($1, $2)", [sourceKey, counts]);
      await client.query("COMMIT");
      logger.info({ sourceKey, counts }, "SQLite data imported into PostgreSQL");
    }
  } catch (error) {
    await client.query("ROLLBACK").catch((rollbackError: unknown) => logger.error({ err: rollbackError }, "Could not roll back SQLite import"));
    throw error;
  }
} catch (error) {
  logger.fatal({ err: error, sourceKey }, "SQLite import failed");
  process.exitCode = 1;
} finally {
  sqlite?.close();
  client?.release();
  await clientPool.end();
}
