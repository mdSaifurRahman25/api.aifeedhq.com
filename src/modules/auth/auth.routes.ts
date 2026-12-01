import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { getAuthProvidersHandler, getMeHandler } from './auth.controller.js';

export const authRouter = Router();

authRouter.get('/auth/providers', getAuthProvidersHandler);
authRouter.get('/me', requireAuth, getMeHandler);
