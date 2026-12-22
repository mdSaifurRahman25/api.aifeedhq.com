import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  studioEstimateHandler,
  studioGenerateCarouselHandler,
  studioGenerateImageHandler,
  studioGenerateTextHandler,
  studioRegenerateCarouselSlideHandler,
  studioUploadBatchHandler,
  studioVideoEstimateHandler,
  studioVideoPlanScriptHandler,
  studioVideoQueueHandler,
  studioVideoUploadEphemeralHandler,
  studioVideoVoiceRecordHandler,
} from './studio.controller.js';

export const studioRouter = Router();

studioRouter.use(requireAuth, requireTenantContext);

studioRouter.get('/estimate', studioEstimateHandler);

studioRouter.post(
  '/text/generate',
  rateLimitByTenant({ keyPrefix: 'studio-text', limit: 30, windowSeconds: 60 }),
  studioGenerateTextHandler,
);

studioRouter.post(
  '/image/generate',
  rateLimitByTenant({ keyPrefix: 'studio-image', limit: 25, windowSeconds: 60 }),
  studioGenerateImageHandler,
);

studioRouter.post(
  '/carousel/generate',
  rateLimitByTenant({ keyPrefix: 'studio-carousel', limit: 15, windowSeconds: 60 }),
  studioGenerateCarouselHandler,
);

studioRouter.post(
  '/carousel/regenerate-slide',
  rateLimitByTenant({ keyPrefix: 'studio-car-slide', limit: 30, windowSeconds: 60 }),
  studioRegenerateCarouselSlideHandler,
);

studioRouter.post(
  '/media/upload-batch',
  rateLimitByTenant({ keyPrefix: 'studio-upload-batch', limit: 20, windowSeconds: 60 }),
  studioUploadBatchHandler,
);

studioRouter.post(
  '/video/voice-record',
  rateLimitByTenant({ keyPrefix: 'studio-voice-rec', limit: 15, windowSeconds: 60 }),
  studioVideoVoiceRecordHandler,
);

studioRouter.post(
  '/video/plan-script',
  rateLimitByTenant({ keyPrefix: 'studio-video-plan', limit: 25, windowSeconds: 60 }),
  studioVideoPlanScriptHandler,
);

studioRouter.post(
  '/video/estimate',
  studioVideoEstimateHandler,
);

studioRouter.post(
  '/video/upload-ephemeral',
  rateLimitByTenant({ keyPrefix: 'studio-video-eph', limit: 35, windowSeconds: 60 }),
  studioVideoUploadEphemeralHandler,
);

studioRouter.post(
  '/video/queue',
  rateLimitByTenant({ keyPrefix: 'studio-video-queue', limit: 20, windowSeconds: 60 }),
  studioVideoQueueHandler,
);
