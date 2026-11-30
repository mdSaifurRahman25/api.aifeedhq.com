import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  getDashboardMetricsHandler,
  getPostLogsHandler,
  schedulePostHandler,
  syncPostsHandler,
} from './posts.controller.js';

export const postsRouter = Router();
export const postLogsRouter = Router();

postsRouter.use(requireAuth, requireTenantContext);
postLogsRouter.use(requireAuth, requireTenantContext);

postsRouter.get('/metrics', getDashboardMetricsHandler);

postsRouter.post(
  '/schedule',
  rateLimitByTenant({ keyPrefix: 'posts-schedule', limit: 60, windowSeconds: 60 }),
  schedulePostHandler,
);
postsRouter.post(
  '/sync',
  rateLimitByTenant({ keyPrefix: 'posts-sync', limit: 20, windowSeconds: 60 }),
  syncPostsHandler,
);
postLogsRouter.get('/posts', getPostLogsHandler);
