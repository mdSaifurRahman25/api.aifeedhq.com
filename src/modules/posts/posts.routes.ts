import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  cancelQueuedPostHandler,
  generateMotionScriptsHandler,
  generatePostPreviewHandler,
  generateReelSlideImageHandler,
  generateReelSlideScriptsHandler,
  getDashboardMetricsHandler,
  getPostLogsHandler,
  renderMotionReelPreviewHandler,
  renderReelPreviewHandler,
  scheduleBulkPostsHandler,
  schedulePostHandler,
  suggestTopicsHandler,
  syncPostsHandler,
  updateQueuedPostHandler,
  uploadPostMediaHandler,
  uploadReelAudioHandler,
} from './posts.controller.js';

export const postsRouter = Router();
export const postLogsRouter = Router();

postsRouter.use(requireAuth, requireTenantContext);
postLogsRouter.use(requireAuth, requireTenantContext);

postsRouter.get('/metrics', getDashboardMetricsHandler);

postsRouter.post(
  '/generate-preview',
  rateLimitByTenant({ keyPrefix: 'posts-generate-preview', limit: 30, windowSeconds: 60 }),
  generatePostPreviewHandler,
);
postsRouter.post(
  '/media/upload',
  rateLimitByTenant({ keyPrefix: 'posts-media-upload', limit: 30, windowSeconds: 60 }),
  uploadPostMediaHandler,
);
postsRouter.post(
  '/reel/slide-scripts',
  rateLimitByTenant({ keyPrefix: 'posts-reel-slide-scripts', limit: 30, windowSeconds: 60 }),
  generateReelSlideScriptsHandler,
);
postsRouter.post(
  '/reel/slide-image',
  rateLimitByTenant({ keyPrefix: 'posts-reel-slide-image', limit: 60, windowSeconds: 60 }),
  generateReelSlideImageHandler,
);
postsRouter.post(
  '/reel/audio/upload',
  rateLimitByTenant({ keyPrefix: 'posts-reel-audio-upload', limit: 20, windowSeconds: 60 }),
  uploadReelAudioHandler,
);
postsRouter.post(
  '/reel/render-preview',
  rateLimitByTenant({ keyPrefix: 'posts-reel-render', limit: 15, windowSeconds: 60 }),
  renderReelPreviewHandler,
);
postsRouter.post(
  '/reel/motion-scripts',
  rateLimitByTenant({ keyPrefix: 'posts-reel-motion-scripts', limit: 30, windowSeconds: 60 }),
  generateMotionScriptsHandler,
);
postsRouter.post(
  '/reel/render-motion-preview',
  rateLimitByTenant({ keyPrefix: 'posts-reel-render-motion', limit: 20, windowSeconds: 60 }),
  renderMotionReelPreviewHandler,
);
postsRouter.post(
  '/schedule',
  rateLimitByTenant({ keyPrefix: 'posts-schedule', limit: 60, windowSeconds: 60 }),
  schedulePostHandler,
);
postsRouter.post(
  '/schedule/bulk',
  rateLimitByTenant({ keyPrefix: 'posts-schedule-bulk', limit: 20, windowSeconds: 60 }),
  scheduleBulkPostsHandler,
);
postsRouter.post(
  '/suggest-topics',
  rateLimitByTenant({ keyPrefix: 'posts-suggest-topics', limit: 20, windowSeconds: 60 }),
  suggestTopicsHandler,
);
postsRouter.post(
  '/sync',
  rateLimitByTenant({ keyPrefix: 'posts-sync', limit: 20, windowSeconds: 60 }),
  syncPostsHandler,
);
postsRouter.patch('/:postLogId', updateQueuedPostHandler);
postsRouter.delete('/:postLogId', cancelQueuedPostHandler);
postLogsRouter.get('/posts', getPostLogsHandler);
