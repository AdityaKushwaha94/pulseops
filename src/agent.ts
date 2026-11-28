import os from "node:os";
import { parseArgs } from "node:util";
import si from "systeminformation";
import { z } from "zod";
import { logger } from "./logger.js";

const args = parseArgs({
  options: {
    url: { type: "string", default: process.env.PULSEOPS_URL },
    "server-id": { type: "string", default: process.env.PULSEOPS_SERVER_ID },
    "token-file": { type: "string", default: process.env.PULSEOPS_AGENT_TOKEN_FILE },
    interval: { type: "string", default: process.env.PULSEOPS_AGENT_INTERVAL ?? "15" }
  },
  strict: true,
  allowPositionals: false
}).values;

const optionsSchema = z.object({
  url: z.string().url(),
  serverId: z.string().min(1).max(100),
  tokenFile: z.string().min(1),
  interval: z.coerce.number().int().min(5).max(3600)
});
const options = optionsSchema.parse({
  url: args.url,
  serverId: args["server-id"],
  tokenFile: args["token-file"],
  interval: args.interval
});

const baseUrl = new URL(options.url);
const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);
if (baseUrl.protocol !== "https:" && !localHosts.has(baseUrl.hostname)) {
  throw new Error("PulseOps agent requires HTTPS except when connecting to localhost.");
}

async function readAgentToken(): Promise<string> {
  const { readFile, stat } = await import("node:fs/promises");
  const metadata = await stat(options.tokenFile);
  if (process.platform !== "win32" && (metadata.mode & 0o077) !== 0) {
    throw new Error("Agent token file must be readable only by its owner (run chmod 600).");
  }
  const token = (await readFile(options.tokenFile, "utf8")).trim();
  if (token.length < 32) throw new Error("Agent token file must contain the enrollment token.");
  return token;
}

async function sample(): Promise<Record<string, number>> {
  const [load, memory, filesystems] = await Promise.all([si.currentLoad(), si.mem(), si.fsSize()]);
  const root = process.platform === "win32" ? "c:" : "/";
  const disk = filesystems.find((item) => item.mount.toLowerCase() === root) ??
    filesystems.find((item) => item.mount === "/") ??
    filesystems[0];
  const diskSize = disk?.size ?? 0;
  return {
    cpu_percent: Number(Math.min(100, Math.max(0, load.currentLoad)).toFixed(2)),
    memory_percent: memory.total > 0 ? Number((memory.used / memory.total * 100).toFixed(2)) : 0,
    disk_percent: diskSize > 0 ? Number((disk!.used / diskSize * 100).toFixed(2)) : 0,
    memory_total_bytes: memory.total,
    disk_total_bytes: diskSize,
    load_1m: Number(os.loadavg()[0]?.toFixed(2) ?? 0),
    uptime_seconds: Math.floor(os.uptime())
  };
}

async function send(token: string): Promise<void> {
  const response = await fetch(new URL("/api/v1/ingest/" + encodeURIComponent(options.serverId), baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", "x-agent-token": token },
    body: JSON.stringify(await sample()),
    signal: AbortSignal.timeout(10_000)
  });
  await response.arrayBuffer();
  if (!response.ok) throw new Error("Ingestion returned HTTP " + response.status);
}

const token = await readAgentToken();
let failures = 0;
logger.info({ serverId: options.serverId, intervalSeconds: options.interval }, "PulseOps agent started");

while (true) {
  try {
    await send(token);
    failures = 0;
  } catch (error) {
    failures += 1;
    logger.warn({ err: error, failures }, "Could not send host metrics");
  }
  const backoff = failures === 0 ? options.interval * 1000 : Math.min(300_000, options.interval * 1000 * (2 ** Math.min(failures, 5)));
  const jitter = Math.floor(Math.random() * Math.min(5_000, backoff * 0.1));
  await new Promise((resolve) => setTimeout(resolve, backoff + jitter));
}
