import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import { getPostLogsHandler, syncPostsHandler } from './posts.controller.js';

export const postsRouter = Router();
export const postLogsRouter = Router();

postsRouter.use(requireAuth, requireTenantContext);
postLogsRouter.use(requireAuth, requireTenantContext);

postsRouter.post(
  '/sync',
  rateLimitByTenant({ keyPrefix: 'posts-sync', limit: 20, windowSeconds: 60 }),
  syncPostsHandler,
);
postLogsRouter.get('/posts', getPostLogsHandler);
