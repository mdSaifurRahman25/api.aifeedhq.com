import 'dotenv/config';
import { closeMongoDB, connectToMongoDB } from './config/db.js';
import { validateEnv } from './config/env.js';
import { closeRedis, connectRedis } from './config/redis.js';
import { startSchedulerCron, stopSchedulerCron } from './workers/scheduler.js';

/**
 * Dedicated standalone background worker entrypoint (`node dist/worker.js` / `npm run start:worker`).
 * Scales independently from the HTTP API container using Redis distributed locks.
 */
export async function startWorkerProcess(): Promise<void> {
  validateEnv();
  await connectToMongoDB();
  await connectRedis();

  startSchedulerCron({ force: true });

  const shutdown = async () => {
    stopSchedulerCron();
    await Promise.all([closeMongoDB(), closeRedis()]);
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (!process.argv.includes('--no-auto-start')) {
  void startWorkerProcess();
}
