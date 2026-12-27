import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import {
  getAuthProvidersHandler,
  getMeHandler,
  googleMobileCallbackHandler,
  googleMobileExchangeHandler,
  googleMobileInitHandler,
  googleMobilePollHandler,
  googleMobileStartHandler,
} from './auth.controller.js';

export const authRouter = Router();

authRouter.get('/auth/providers', getAuthProvidersHandler);
authRouter.post(
  '/auth/google/mobile-init',
  rateLimitByTenant({ keyPrefix: 'mob-oauth-init', limit: 30, windowSeconds: 60 }),
  googleMobileInitHandler,
);
authRouter.get(
  '/auth/google/mobile-poll',
  rateLimitByTenant({ keyPrefix: 'mob-oauth-poll', limit: 120, windowSeconds: 60 }),
  googleMobilePollHandler,
);
authRouter.get('/auth/google/mobile-start', googleMobileStartHandler);
authRouter.get('/auth/google/mobile-callback', googleMobileCallbackHandler);
authRouter.post(
  '/auth/google/mobile-exchange',
  rateLimitByTenant({ keyPrefix: 'mob-oauth-ex', limit: 20, windowSeconds: 60 }),
  googleMobileExchangeHandler,
);
authRouter.get('/me', requireAuth, getMeHandler);
