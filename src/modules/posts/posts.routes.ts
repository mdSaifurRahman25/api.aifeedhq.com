import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { getPostLogsHandler, syncPostsHandler } from './posts.controller.js';

export const postsRouter = Router();
export const postLogsRouter = Router();

postsRouter.use(requireAuth);
postLogsRouter.use(requireAuth);

postsRouter.post('/sync', syncPostsHandler);
postLogsRouter.get('/posts', getPostLogsHandler);
