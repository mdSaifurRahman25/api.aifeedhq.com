import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  deleteIdeaBriefHandler,
  deleteIdeaSessionHandler,
  finalizeIdeaBriefHandler,
  getIdeaBriefHandler,
  getIdeaSessionHandler,
  ideaChatTurnHandler,
  launchIdeaBriefHandler,
  listIdeaBriefsHandler,
  listIdeaSessionsHandler,
  updateIdeaBriefHandler,
} from './idea.controller.js';

export const ideasRouter = Router();

ideasRouter.use(requireAuth, requireTenantContext);

ideasRouter.post(
  '/chat/turn',
  rateLimitByTenant({ keyPrefix: 'ideas-chat-turn', limit: 30, windowSeconds: 60 }),
  ideaChatTurnHandler,
);
ideasRouter.get('/sessions', listIdeaSessionsHandler);
ideasRouter.get('/sessions/:id', getIdeaSessionHandler);
ideasRouter.delete('/sessions/:id', deleteIdeaSessionHandler);

ideasRouter.post(
  '/briefs',
  rateLimitByTenant({ keyPrefix: 'ideas-briefs-write', limit: 30, windowSeconds: 60 }),
  finalizeIdeaBriefHandler,
);
ideasRouter.get('/briefs', listIdeaBriefsHandler);
ideasRouter.get('/briefs/:id', getIdeaBriefHandler);
ideasRouter.patch('/briefs/:id', updateIdeaBriefHandler);
ideasRouter.delete('/briefs/:id', deleteIdeaBriefHandler);
ideasRouter.post(
  '/briefs/:id/launch',
  rateLimitByTenant({ keyPrefix: 'ideas-brief-launch', limit: 15, windowSeconds: 60 }),
  launchIdeaBriefHandler,
);
