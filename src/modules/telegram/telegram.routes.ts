import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  getTelegramStatusHandler,
  startTelegramVerificationHandler,
  telegramWebhookHandler,
} from './telegram.controller.js';

export const telegramRouter = Router();

// Public webhook called by Telegram servers (authenticated via X-Telegram-Bot-Api-Secret-Token)
telegramRouter.post('/webhook', telegramWebhookHandler);

// Authenticated tenant endpoints
telegramRouter.get(
  '/verification/status',
  requireAuth,
  requireTenantContext,
  getTelegramStatusHandler,
);
telegramRouter.post(
  '/verification/start',
  requireAuth,
  requireTenantContext,
  rateLimitByTenant({ keyPrefix: 'tg-verify', limit: 15, windowSeconds: 60 }),
  startTelegramVerificationHandler,
);
