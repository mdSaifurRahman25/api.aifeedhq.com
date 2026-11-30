import { Router } from 'express';
import {
  receiveFacebookWebhookHandler,
  verifyFacebookWebhookHandler,
} from './webhooks.controller.js';

export const webhooksRouter = Router();

webhooksRouter.get('/facebook', verifyFacebookWebhookHandler);
webhooksRouter.post('/facebook', receiveFacebookWebhookHandler);
