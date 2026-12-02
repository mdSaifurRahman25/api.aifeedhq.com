import { Router } from 'express';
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
authRouter.post('/auth/google/mobile-init', googleMobileInitHandler);
authRouter.get('/auth/google/mobile-poll', googleMobilePollHandler);
authRouter.get('/auth/google/mobile-start', googleMobileStartHandler);
authRouter.get('/auth/google/mobile-callback', googleMobileCallbackHandler);
authRouter.post('/auth/google/mobile-exchange', googleMobileExchangeHandler);
authRouter.get('/me', requireAuth, getMeHandler);
