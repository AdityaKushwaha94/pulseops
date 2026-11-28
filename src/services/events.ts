import type { RequestHandler, Response } from "express";
import { redis } from "../redis.js";
import { logger } from "../logger.js";

type Client = { response: Response; recycleTimer: NodeJS.Timeout };
const clients = new Set<Client>();
let subscriberReady = false;
let subscriber: ReturnType<typeof redis.duplicate> | undefined;
let keepaliveTimer: NodeJS.Timeout | undefined;
let publishTimer: NodeJS.Timeout | undefined;
let pendingSignal = false;

export async function startEventSubscriber(): Promise<void> {
  if (subscriberReady) return;
  subscriber = redis.duplicate();
  subscriber.on("error", (error) => logger.error({ err: error }, "Redis event subscriber error"));
  await subscriber.connect();
  await subscriber.subscribe("pulseops:dashboard-events", (message) => {
    for (const client of clients) {
      if (client.response.destroyed || client.response.writableEnded) {
        clients.delete(client);
        continue;
      }
      try {
        client.response.write("event: refresh\ndata: " + message + "\n\n");
      } catch {
        clients.delete(client);
      }
    }
  });
  subscriberReady = true;
  keepaliveTimer = setInterval(() => {
    const now = Date.now();
    for (const client of clients) {
      if (client.response.destroyed || client.response.writableEnded) {
        clients.delete(client);
        continue;
      }
      try {
        client.response.write(": keepalive " + now + "\n\n");
      } catch {
        clients.delete(client);
      }
    }
  }, 25_000).unref();
}

export async function publishDashboardRefresh(): Promise<void> {
  pendingSignal = true;
  if (publishTimer) return;
  publishTimer = setTimeout(async () => {
    publishTimer = undefined;
    if (!pendingSignal) return;
    pendingSignal = false;
    try {
      const lease = await redis.set("pulseops:dashboard-events:debounce", "1", { EX: 5, NX: true });
      if (lease === "OK") {
        await redis.publish("pulseops:dashboard-events", JSON.stringify({ at: new Date().toISOString() }));
      }
    } catch (error) {
      logger.warn({ err: error }, "Dashboard refresh event could not be published");
    }
  }, 1_000);
  publishTimer.unref();
}

export async function stopEventStreams(): Promise<void> {
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  for (const client of clients) {
    clearTimeout(client.recycleTimer);
    client.response.write("event: shutdown\ndata: {}\n\n");
    client.response.end();
  }
  clients.clear();
  if (subscriber?.isOpen) await subscriber.quit();
  subscriberReady = false;
}

export const eventsHandler: RequestHandler = (request, response) => {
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
  const client = { response, recycleTimer };
  clients.add(client);
  response.on("close", () => {
    clearTimeout(recycleTimer);
    clients.delete(client);
  });
};
