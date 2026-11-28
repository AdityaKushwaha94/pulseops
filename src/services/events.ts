import type { RequestHandler, Response } from "express";
import { authContext } from "../security.js";
import { redis } from "../redis.js";
import { logger } from "../logger.js";

type Client = { response: Response; recycleTimer: NodeJS.Timeout; organizationId: string; userId: string };
const clients = new Set<Client>();
const maxBufferedBytes = 64 * 1024;
let subscriberReady = false;
let subscriber: ReturnType<typeof redis.duplicate> | undefined;
let keepaliveTimer: NodeJS.Timeout | undefined;
let publishTimer: NodeJS.Timeout | undefined;
const pendingOrganizations = new Set<string>();

function removeClient(client: Client, endResponse = false): void {
  clients.delete(client);
  clearTimeout(client.recycleTimer);
  if (endResponse && !client.response.destroyed && !client.response.writableEnded) {
    try {
      client.response.end();
    } catch {
      client.response.destroy();
    }
  }
}

function pruneOrBackpress(client: Client): boolean {
  const response = client.response;
  if (response.destroyed || response.writableEnded) {
    removeClient(client);
    return true;
  }
  if (response.writableLength > maxBufferedBytes) {
    removeClient(client, true);
    return true;
  }
  return false;
}

export async function startEventSubscriber(): Promise<void> {
  if (subscriberReady) return;
  subscriber = redis.duplicate();
  subscriber.on("error", (error) => logger.error({ err: error }, "Redis event subscriber error"));
  await subscriber.connect();
  await subscriber.subscribe("pulseops:dashboard-events", (message) => {
    let organizationId: string;
    try {
      const event = JSON.parse(message) as { organizationId?: unknown };
      if (typeof event.organizationId !== "string") return;
      organizationId = event.organizationId;
    } catch {
      logger.warn("Ignored malformed dashboard refresh event");
      return;
    }
    for (const client of clients) {
      if (client.organizationId !== organizationId) continue;
      if (pruneOrBackpress(client)) continue;
      try {
        client.response.write("event: refresh\ndata: " + message + "\n\n");
      } catch {
        removeClient(client, true);
      }
    }
  });
  subscriberReady = true;
  keepaliveTimer = setInterval(() => {
    const now = Date.now();
    for (const client of clients) {
      if (pruneOrBackpress(client)) continue;
      try {
        client.response.write(": keepalive " + now + "\n\n");
      } catch {
        removeClient(client, true);
      }
    }
  }, 25_000).unref();
}

export async function publishDashboardRefresh(organizationId: string): Promise<void> {
  pendingOrganizations.add(organizationId);
  if (publishTimer) return;
  publishTimer = setTimeout(async () => {
    publishTimer = undefined;
    const organizations = [...pendingOrganizations];
    pendingOrganizations.clear();
    for (const pendingOrganizationId of organizations) {
      try {
        const lease = await redis.set("pulseops:dashboard-events:debounce:" + pendingOrganizationId, "1", { EX: 5, NX: true });
        if (lease === "OK") {
          await redis.publish("pulseops:dashboard-events", JSON.stringify({ organizationId: pendingOrganizationId, at: new Date().toISOString() }));
        }
      } catch (error) {
        logger.warn({ err: error, organizationId: pendingOrganizationId }, "Dashboard refresh event could not be published");
      }
    }
  }, 1_000);
  publishTimer.unref();
}

export async function stopEventStreams(): Promise<void> {
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  keepaliveTimer = undefined;
  if (publishTimer) clearTimeout(publishTimer);
  publishTimer = undefined;
  pendingOrganizations.clear();
  for (const client of [...clients]) {
    try {
      if (!client.response.destroyed && !client.response.writableEnded) {
        client.response.write("event: shutdown\ndata: {}\n\n");
      }
    } catch {
      client.response.destroy();
    } finally {
      removeClient(client, true);
    }
  }
  const activeSubscriber = subscriber;
  subscriber = undefined;
  subscriberReady = false;
  if (activeSubscriber) {
    try {
      if (activeSubscriber.isOpen) await activeSubscriber.quit();
      else await activeSubscriber.disconnect();
    } catch (error) {
      activeSubscriber.destroy();
      throw error;
    }
  }
}

export const eventsHandler: RequestHandler = (request, response) => {
  const auth = authContext(request);
  const userConnections = [...clients].filter((client) => client.userId === auth.userId).length;
  if (userConnections >= 3) {
    response.setHeader("Retry-After", "30");
    response.status(429).json({ detail: "This account already has three live dashboard connections on this API replica." });
    return;
  }
  response.status(200);
  response.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });
  response.flushHeaders();
  response.write("retry: 5000\n\n");
  const recycleTimer = setTimeout(() => response.end(), 30 * 60 * 1000);
  recycleTimer.unref();
  const client = { response, recycleTimer, organizationId: auth.organizationId, userId: auth.userId };
  clients.add(client);
  response.on("close", () => {
    removeClient(client);
  });
};
