import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import { getPostLogsHandler, syncPostsHandler } from './posts.controller.js';

export const postsRouter = Router();
export const postLogsRouter = Router();

postsRouter.use(requireAuth, requireTenantContext);
postLogsRouter.use(requireAuth, requireTenantContext);

postsRouter.post('/sync', syncPostsHandler);
postLogsRouter.get('/posts', getPostLogsHandler);
