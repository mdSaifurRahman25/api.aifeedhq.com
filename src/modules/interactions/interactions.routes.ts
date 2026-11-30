import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import { getInteractionLogsHandler } from './interactions.controller.js';

export const interactionLogsRouter = Router();

interactionLogsRouter.use(requireAuth, requireTenantContext);

interactionLogsRouter.get('/interactions', getInteractionLogsHandler);
