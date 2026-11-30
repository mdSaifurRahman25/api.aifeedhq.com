import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  getBrainHandler,
  previewSheetsHandler,
  refreshBrainHandler,
} from './google.controller.js';

export const googleRouter = Router();

googleRouter.get('/brain', requireAuth, requireTenantContext, getBrainHandler);
googleRouter.post(
  '/brain/refresh',
  requireAuth,
  requireTenantContext,
  refreshBrainHandler,
);
googleRouter.get(
  '/sheets/preview',
  requireAuth,
  requireTenantContext,
  previewSheetsHandler,
);
