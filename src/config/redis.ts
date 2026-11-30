import { createClient, RedisClientType } from 'redis';

let redisClient: RedisClientType | null = null;
let redisReady = false;
let redisConnectPromise: Promise<void> | null = null;

interface MemoryCacheEntry {
  value: string;
  expiresAt: number;
}

interface MemoryRateEntry {
  count: number;
  expiresAt: number;
}

const memoryCache = new Map<string, MemoryCacheEntry>();
const memoryRateLimits = new Map<string, MemoryRateEntry>();

function getRedisUrl(): string {
  return process.env.REDIS_URL?.trim() || '';
}

/**
 * Connects to Redis when `REDIS_URL` is configured. Fails gracefully in local dev if offline.
 */
export async function connectRedis(): Promise<boolean> {
  const url = getRedisUrl();
  if (!url) {
    return false;
  }
  if (redisClient && redisReady) {
    return true;
  }
  if (redisConnectPromise) {
    await redisConnectPromise;
    return redisReady;
  }

  redisConnectPromise = (async () => {
    try {
      const client = createClient({
        url,
        socket: {
          connectTimeout: 2000,
          reconnectStrategy: (retries) => {
            if (retries > 2) return false;
            return 500;
          },
        },
      });

      client.on('error', (err) => {
        if (redisReady) {
          console.warn('[redis] Connection error:', err instanceof Error ? err.message : String(err));
        }
        redisReady = false;
      });
      client.on('ready', () => {
        redisReady = true;
      });
      client.on('end', () => {
        redisReady = false;
      });

      await client.connect();
      redisClient = client as RedisClientType;
      redisReady = true;
      console.log('[redis] Connected to Redis');
    } catch (err) {
      redisReady = false;
      redisClient = null;
      console.warn(
        '[redis] Unavailable, using in-memory fallback:',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      redisConnectPromise = null;
    }
  })();

  await redisConnectPromise;
  return redisReady;
}

export function isRedisConnected(): boolean {
  return Boolean(redisClient && redisReady && redisClient.isOpen);
}

export async function closeRedis(): Promise<void> {
  if (redisClient && redisClient.isOpen) {
    await redisClient.quit();
  }
  redisClient = null;
  redisReady = false;
}

export async function cacheGetJson<T>(key: string): Promise<T | null> {
  if (isRedisConnected() && redisClient) {
    try {
      const raw = await redisClient.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      // Fall back to in-memory cache
    }
  }

  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    memoryCache.delete(key);
    return null;
  }
  return JSON.parse(entry.value) as T;
}

export async function cacheSetJson(
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<void> {
  const serialized = JSON.stringify(value);
  if (isRedisConnected() && redisClient) {
    try {
      await redisClient.set(key, serialized, { EX: ttlSeconds });
      return;
    } catch {
      // Fall back to in-memory cache
    }
  }

  memoryCache.set(key, {
    value: serialized,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
}

export async function cacheDel(key: string): Promise<void> {
  memoryCache.delete(key);
  if (isRedisConnected() && redisClient) {
    try {
      await redisClient.del(key);
    } catch {
      // Ignore Redis delete failure
    }
  }
}

/**
 * Atomically claims a key once for `ttlSeconds` (`SET key 1 NX EX ttl`).
 * Returns `true` for the first caller, `false` for duplicates within TTL.
 */
export async function claimDistributedKeyOnce(
  key: string,
  ttlSeconds: number,
): Promise<boolean> {
  if (isRedisConnected() && redisClient) {
    try {
      const result = await redisClient.set(key, '1', { NX: true, EX: ttlSeconds });
      return result === 'OK';
    } catch {
      // Fall back to synchronous in-memory map
    }
  }

  const now = Date.now();
  const existing = memoryCache.get(key);
  if (existing && existing.expiresAt > now) {
    return false;
  }
  memoryCache.set(key, {
    value: '1',
    expiresAt: now + ttlSeconds * 1000,
  });
  return true;
}

/**
 * Exposes active Redis client (or null when running with in-memory fallback).
 */
export function getRedisClient(): RedisClientType | null {
  return isRedisConnected() ? redisClient : null;
}

export async function consumeRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<{
  allowed: boolean;
  count: number;
  remaining: number;
  retryAfterSeconds: number;
}> {
  if (isRedisConnected() && redisClient) {
    try {
      const count = await redisClient.incr(key);
      if (count === 1) {
        await redisClient.expire(key, windowSeconds);
      }
      const ttl = await redisClient.ttl(key);
      const retryAfterSeconds = ttl > 0 ? ttl : windowSeconds;
      return {
        allowed: count <= limit,
        count,
        remaining: Math.max(0, limit - count),
        retryAfterSeconds,
      };
    } catch {
      // Fall back to in-memory counter
    }
  }

  const now = Date.now();
  const existing = memoryRateLimits.get(key);
  if (!existing || existing.expiresAt <= now) {
    memoryRateLimits.set(key, {
      count: 1,
      expiresAt: now + windowSeconds * 1000,
    });
    return {
      allowed: true,
      count: 1,
      remaining: Math.max(0, limit - 1),
      retryAfterSeconds: windowSeconds,
    };
  }

  existing.count += 1;
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((existing.expiresAt - now) / 1000),
  );
  return {
    allowed: existing.count <= limit,
    count: existing.count,
    remaining: Math.max(0, limit - existing.count),
    retryAfterSeconds,
  };
}
