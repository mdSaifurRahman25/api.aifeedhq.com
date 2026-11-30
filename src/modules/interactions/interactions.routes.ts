import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { getInteractionLogsHandler } from './interactions.controller.js';

export const interactionLogsRouter = Router();

interactionLogsRouter.use(requireAuth);

interactionLogsRouter.get('/interactions', getInteractionLogsHandler);
