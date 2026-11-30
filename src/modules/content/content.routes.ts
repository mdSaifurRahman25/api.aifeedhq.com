import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  generateContentHandler,
  getCapabilitiesHandler,
} from './content.controller.js';

export const contentRouter = Router();

contentRouter.get(
  '/media/capabilities',
  requireAuth,
  requireTenantContext,
  getCapabilitiesHandler,
);
contentRouter.post(
  '/content/generate',
  requireAuth,
  requireTenantContext,
  rateLimitByTenant({ keyPrefix: 'content-gen', limit: 30, windowSeconds: 60 }),
  generateContentHandler,
);
