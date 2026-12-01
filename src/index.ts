import 'dotenv/config';
import { createApp } from './app.js';
import { closeMongoDB, connectToMongoDB } from './config/db.js';
import { validateEnv } from './config/env.js';
import { closeRedis, connectRedis } from './config/redis.js';
import { ensureJwksMatchesSecret } from './core/auth.js';
import { startSchedulerCron, stopSchedulerCron } from './workers/scheduler.js';

const port = Number(process.env.PORT) || 5000;
const isWorkerOnlyMode = process.argv.includes('--worker');

async function startServer(): Promise<void> {
  validateEnv();

  try {
    await connectToMongoDB();
    await ensureJwksMatchesSecret();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('MongoDB connection failed:', message);
    if (message.includes('SSL alert number 80') || message.includes('tlsv1 alert')) {
      console.error(
        'Hint: MongoDB Atlas rejected the TLS handshake. Check Atlas Network Access (IP Whitelist) and MONGODB_URI.',
      );
    }
  }

  await connectRedis();

  if (isWorkerOnlyMode) {
    startSchedulerCron({ force: true });
    const shutdownWorker = async () => {
      stopSchedulerCron();
      await Promise.all([closeMongoDB(), closeRedis()]);
      process.exit(0);
    };
    process.on('SIGINT', shutdownWorker);
    process.on('SIGTERM', shutdownWorker);
    return;
  }

  const app = createApp();
  const server = app.listen(port, () => {
    console.log(`Server is running successfully at http://localhost:${port}`);
    startSchedulerCron();
  });

  const shutdown = async () => {
    stopSchedulerCron();
    server.close(async () => {
      await Promise.all([closeMongoDB(), closeRedis()]);
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void startServer();
