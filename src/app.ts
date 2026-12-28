import path from 'node:path';
import { toNodeHandler } from 'better-auth/node';
import cors from 'cors';
import express, { Express, Request, Response } from 'express';
import { isDbConnected } from './config/db.js';
import { getAllowedOrigins } from './config/env.js';
import { isRedisConnected } from './config/redis.js';
import { auth } from './core/auth.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { affiliateRouter } from './modules/affiliates/affiliate.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { billingRouter } from './modules/billing/billing.routes.js';
import { channelsRouter } from './modules/channels/channels.routes.js';
import { contentRouter } from './modules/content/content.routes.js';
import { googleRouter } from './modules/google/google.routes.js';
import { ideasRouter } from './modules/ideas/idea.routes.js';
import { interactionLogsRouter } from './modules/interactions/interactions.routes.js';
import { postLogsRouter, postsRouter } from './modules/posts/posts.routes.js';
import { profileRouter } from './modules/profile/profile.routes.js';
import { studioRouter } from './modules/studio/studio.routes.js';
import { telegramRouter } from './modules/telegram/telegram.routes.js';
import { tenantsRouter } from './modules/tenants/tenants.routes.js';
import { vaultRouter } from './modules/vault/vault.routes.js';
import { webhooksRouter } from './modules/webhooks/webhooks.routes.js';
import {
  legacyWorkspaceRouter,
  workspacesRouter,
} from './modules/workspaces/workspaces.routes.js';

/**
 * Creates and configures the Express 5 application instance with Modular MVC routes.
 */
export function createApp(): Express {
  const app = express();
  app.set('trust proxy', 1);

  const allowedOrigins = getAllowedOrigins();
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin.replace(/\/+$/, ''))) {
          callback(null, true);
          return;
        }
        callback(new Error(`Origin ${origin} is not allowed by CORS`));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Tenant-Id', 'X-Timezone'],
    }),
  );

  // Mount explicit custom auth endpoints before Better Auth catch-all so legacy /api/auth/* paths resolve cleanly.
  app.use('/api', authRouter);
  // Mount Better Auth handler before express.json() so it can consume raw request streams.
  app.all('/api/auth/*splat', toNodeHandler(auth));

  app.post(
    ['/api/v1/workspaces/:id/voice', '/api/workspaces/:id/voice'],
    express.json({ limit: '16mb' }),
  );
  app.post(
    ['/api/v1/posts/generate-preview', '/api/posts/generate-preview'],
    express.json({ limit: '18mb' }),
  );
  app.post(
    ['/api/v1/posts/media/upload', '/api/posts/media/upload'],
    express.json({ limit: '16mb' }),
  );
  app.post(
    ['/api/v1/profile/avatar', '/api/profile/avatar'],
    express.json({ limit: '4mb' }),
  );
  app.post(
    ['/api/v1/profile/character-pose', '/api/profile/character-pose'],
    express.json({ limit: '16mb' }),
  );
  app.post(
    ['/api/v1/posts/schedule/bulk', '/api/posts/schedule/bulk'],
    express.json({ limit: '8mb' }),
  );
  app.post(
    ['/api/v1/posts/reel/audio/upload', '/api/posts/reel/audio/upload'],
    express.json({ limit: '18mb' }),
  );
  app.post(
    ['/api/v1/posts/reel/render-motion-preview', '/api/posts/reel/render-motion-preview'],
    express.json({ limit: '32mb' }),
  );
  app.post(
    '/api/v1/vault/assets',
    express.json({ limit: '24mb' }),
  );
  app.post(
    '/api/v1/studio/media/upload-batch',
    express.json({ limit: '140mb' }),
  );
  app.post(
    '/api/v1/studio/video/upload-ephemeral',
    express.raw({
      type: ['video/*', 'image/*', 'audio/*', 'application/octet-stream'],
      limit: '35mb',
    }),
  );
  app.use('/api/v1/studio', express.json({ limit: '28mb' }));
  app.use('/api/v1/ideas', express.json({ limit: '24mb' }));
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf;
      },
    }),
  );
  app.use('/uploads', express.static(path.resolve(process.cwd(), 'uploads')));

  app.use((_req: Request, res: Response, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    next();
  });

  app.get('/robots.txt', (_req: Request, res: Response) => {
    res.type('text/plain; charset=utf-8').send('User-agent: *\nDisallow: /\n');
  });

  app.get('/', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'api.aifeedhq.com' });
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      db: isDbConnected() ? 'connected' : 'disconnected',
      redis: isRedisConnected() ? 'connected' : 'fallback',
    });
  });

  // Canonical v1 API routes ({ ok: true, data } / { ok: false, error })
  app.use('/api/v1', authRouter);
  app.use('/api/v1', profileRouter);
  app.use('/api/v1/tenants', tenantsRouter);
  app.use('/api/v1/workspaces', workspacesRouter);
  app.use('/api/v1/channels', channelsRouter);
  app.use('/api/v1', googleRouter);
  app.use('/api/v1', contentRouter);
  app.use('/api/v1/posts', postsRouter);
  app.use('/api/v1/logs', postLogsRouter);
  app.use('/api/v1/logs', interactionLogsRouter);
  app.use('/api/v1/webhooks', webhooksRouter);
  app.use('/api/v1/billing', billingRouter);
  app.use('/api/v1/affiliate', affiliateRouter);
  app.use('/api/v1/telegram', telegramRouter);
  app.use('/api/v1/vault', vaultRouter);
  app.use('/api/v1/studio', studioRouter);
  app.use('/api/v1/ideas', ideasRouter);
  app.use('/api/v1/admin', adminRouter);

  // Backward-compatible /api/* mounts (tenant-isolated with legacy JSON payloads)
  app.use('/api', authRouter);
  app.use('/api/workspaces', workspacesRouter);
  app.use('/api/workspace', legacyWorkspaceRouter);
  app.use('/api', googleRouter);
  app.use('/api', contentRouter);
  app.use('/api/posts', postsRouter);
  app.use('/api/logs', postLogsRouter);
  app.use('/api/logs', interactionLogsRouter);
  app.use('/api/webhooks', webhooksRouter);

  return app;
}
