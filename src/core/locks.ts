import { getRedisClient } from '../config/redis.js';

interface MemoryLockEntry {
  ownerId: string;
  expiresAt: number;
}

const memoryLocks = new Map<string, MemoryLockEntry>();

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

/**
 * Acquires a short-TTL distributed lock (`SET key owner NX EX ttl`).
 * Uses Redis when connected and a synchronous atomic Map fallback in single-process dev/test.
 */
export async function acquireDistributedLock(
  lockKey: string,
  ownerId: string,
  ttlSeconds = 300,
): Promise<boolean> {
  const client = getRedisClient();
  if (client) {
    try {
      const res = await client.set(lockKey, ownerId, { NX: true, EX: ttlSeconds });
      return res === 'OK';
    } catch {
      // Fall back to synchronous in-memory lock
    }
  }

  const now = Date.now();
  const existing = memoryLocks.get(lockKey);
  if (existing && existing.expiresAt > now) {
    return false;
  }

  memoryLocks.set(lockKey, {
    ownerId,
    expiresAt: now + ttlSeconds * 1000,
  });
  return true;
}

/**
 * Releases a distributed lock ONLY if still owned by `ownerId`.
 */
export async function releaseDistributedLock(
  lockKey: string,
  ownerId: string,
): Promise<void> {
  const client = getRedisClient();
  if (client) {
    try {
      await client.eval(RELEASE_LOCK_LUA, {
        keys: [lockKey],
        arguments: [ownerId],
      });
      return;
    } catch {
      // Fall through to in-memory release
    }
  }

  const existing = memoryLocks.get(lockKey);
  if (existing && existing.ownerId === ownerId) {
    memoryLocks.delete(lockKey);
  }
}

/**
 * Pushes a PostLog job ID onto the Redis job notification list (when Redis is connected).
 */
export async function enqueueRedisJobId(jobId: string): Promise<void> {
  const client = getRedisClient();
  if (!client || !jobId) return;
  try {
    await client.rPush('queue:postjobs', jobId);
  } catch {
    // MongoDB QUEUED poll remains authoritative fallback
  }
}
