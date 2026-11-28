import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { logger } from "../logger.js";
import { redis } from "../redis.js";

export async function cachedJson<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
  const cacheKey = "pulseops:cache:" + key;
  const staleKey = cacheKey + ":stale";
  const lockKey = cacheKey + ":lock";
  const read = async (cacheKeyToRead: string): Promise<T | undefined> => {
    const value = await redis.get(cacheKeyToRead);
    return value === null ? undefined : JSON.parse(value) as T;
  };
  const write = async (value: T): Promise<void> => {
    const encoded = JSON.stringify(value);
    await redis.set(cacheKey, encoded, { EX: ttlSeconds });
    await redis.set(staleKey, encoded, { EX: ttlSeconds * 5 });
  };
  const refresh = async (lockToken: string): Promise<T> => {
    try {
      const value = await load();
      await write(value);
      return value;
    } finally {
      await redis.eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
        { keys: [lockKey], arguments: [lockToken] }
      ).catch(() => undefined);
    }
  };

  const cached = await read(cacheKey);
  if (cached !== undefined) return cached;
  const stale = await read(staleKey);
  const lockToken = randomUUID();
  const lock = await redis.set(lockKey, lockToken, { EX: 12, NX: true });
  if (lock === "OK") {
    if (stale !== undefined) {
      void refresh(lockToken).catch((error: unknown) => logger.warn({ err: error, cacheKey }, "Background cache refresh failed"));
      return stale;
    }
    return refresh(lockToken);
  }
  if (stale !== undefined) return stale;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const ready = await read(cacheKey);
    if (ready !== undefined) return ready;
    const nextToken = randomUUID();
    const nextLock = await redis.set(lockKey, nextToken, { EX: 12, NX: true });
    if (nextLock === "OK") return refresh(nextToken);
    await delay(75 + Math.floor(Math.random() * 75));
  }
  throw new Error("Cached dashboard data did not become available in time.");
}

export async function invalidateCachedJson(...keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  await redis.unlink(keys.flatMap((key) => ["pulseops:cache:" + key, "pulseops:cache:" + key + ":stale"]))
    .catch((error: unknown) => logger.warn({ err: error, keys }, "Dashboard cache invalidation failed"));
}

export async function invalidateServerPageCache(): Promise<void> {
  await redis.incr("pulseops:server-page-version")
    .catch((error: unknown) => logger.warn({ err: error }, "Server page cache version could not be advanced"));
}
