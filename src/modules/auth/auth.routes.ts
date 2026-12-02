import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import {
  getAuthProvidersHandler,
  getMeHandler,
  googleMobileCallbackHandler,
  googleMobileExchangeHandler,
  googleMobileStartHandler,
} from './auth.controller.js';

export const authRouter = Router();

authRouter.get('/auth/providers', getAuthProvidersHandler);
authRouter.get('/auth/google/mobile-start', googleMobileStartHandler);
authRouter.get('/auth/google/mobile-callback', googleMobileCallbackHandler);
authRouter.post('/auth/google/mobile-exchange', googleMobileExchangeHandler);
authRouter.get('/me', requireAuth, getMeHandler);
