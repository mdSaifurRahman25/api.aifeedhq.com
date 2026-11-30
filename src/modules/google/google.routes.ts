import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  getBrainHandler,
  previewSheetsHandler,
  refreshBrainHandler,
} from './google.controller.js';

export const googleRouter = Router();

googleRouter.use(requireAuth, requireTenantContext);

googleRouter.get('/brain', getBrainHandler);
googleRouter.post('/brain/refresh', refreshBrainHandler);
googleRouter.get('/sheets/preview', previewSheetsHandler);
