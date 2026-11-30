import { Router } from 'express';
import {
  receiveSocialWebhookHandler,
  verifySocialWebhookHandler,
} from './webhooks.controller.js';

export const webhooksRouter = Router();

// Canonical multi-platform webhook endpoints (/api/v1/webhooks/social/:platform)
webhooksRouter.get('/social/:platform', verifySocialWebhookHandler);
webhooksRouter.post('/social/:platform', receiveSocialWebhookHandler());

// Backward-compatible Meta Facebook endpoint (/api/webhooks/facebook)
webhooksRouter.get('/facebook', verifySocialWebhookHandler);
webhooksRouter.post('/facebook', receiveSocialWebhookHandler('facebook'));
