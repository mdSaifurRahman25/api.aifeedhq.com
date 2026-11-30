import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  generateContentHandler,
  getCapabilitiesHandler,
} from './content.controller.js';

export const contentRouter = Router();

contentRouter.use(requireAuth, requireTenantContext);

contentRouter.get('/media/capabilities', getCapabilitiesHandler);
contentRouter.post('/content/generate', generateContentHandler);
