import { createServer } from "node:http";
import { app, initializeAppDependencies } from "./app.js";
import { config, validateSecurityConfig } from "./config.js";
import { pool } from "./db.js";
import { logger } from "./logger.js";
import { connectRedis, redis } from "./redis.js";
import { ensureBootstrapUser } from "./security.js";
import { stopEventStreams } from "./services/events.js";

validateSecurityConfig();
await Promise.all([pool.query("SELECT 1"), connectRedis(), initializeAppDependencies()]);
await ensureBootstrapUser();

const server = createServer(app);
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 15_000;
server.maxRequestsPerSocket = 1000;

server.listen(config.port, "0.0.0.0", () => {
  logger.info({ port: config.port, poolMax: config.databasePoolMax }, "PulseOps API listening");
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Graceful shutdown started");
  const forceExit = setTimeout(() => {
    logger.error("Graceful shutdown timed out");
    server.closeAllConnections();
    process.exit(1);
  }, 15_000).unref();
  const serverClosed = new Promise<Error | undefined>((resolve) => {
    server.close((error) => resolve(error));
  });
  server.closeIdleConnections();
  await stopEventStreams().catch((streamError: unknown) => {
    logger.error({ err: streamError }, "Could not close all dashboard event streams cleanly");
  });
  const closeError = await serverClosed;
  if (closeError) logger.error({ err: closeError }, "HTTP server close failed");
  await Promise.allSettled([pool.end(), redis.quit()]);
  clearTimeout(forceExit);
  process.exit(closeError ? 1 : 0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
