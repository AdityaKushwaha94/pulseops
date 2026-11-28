import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { config } from "./config.js";
import { logger } from "./logger.js";

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: config.databasePoolMax,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 3_000,
  statement_timeout: 10_000,
  query_timeout: 15_000,
  keepAlive: true,
  application_name: "pulseops-api",
  ssl: config.databaseSsl ? { rejectUnauthorized: true } : undefined
});

pool.on("error", (error) => logger.error({ err: error }, "Idle PostgreSQL client failed"));

export async function inTransaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch((rollbackError: unknown) => {
      logger.error({ err: rollbackError }, "Could not roll back PostgreSQL transaction");
    });
    throw error;
  } finally {
    client.release();
  }
}

export async function queryRows<T extends QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
  const result = await pool.query<T>(sql, values);
  return result.rows;
}
