import { Request, Response } from 'express';
import { SocialPlatform } from '../../channels/types.js';
import { verifyMetaSignature } from '../../core/metaWebhook.js';
import {
  MetaWebhookPayload,
  processMetaSocialWebhook,
  verifyMetaWebhookSubscribeToken,
} from './webhooks.service.js';

export async function verifySocialWebhookHandler(
  req: Request,
  res: Response,
): Promise<void> {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode !== 'subscribe' || typeof token !== 'string' || !token) {
    res.sendStatus(403);
    return;
  }

  const matches = await verifyMetaWebhookSubscribeToken(token);
  if (!matches) {
    res.sendStatus(403);
    return;
  }

  res.status(200).send(typeof challenge === 'string' ? challenge : '');
}

export function receiveSocialWebhookHandler(platformOverride?: SocialPlatform) {
  return (req: Request, res: Response): void => {
    const platform = (
      platformOverride ||
      String(req.params.platform || 'facebook').toLowerCase()
    ) as SocialPlatform;

    if (platform !== 'facebook' && platform !== 'instagram') {
      res.status(400).json({ error: `Unsupported webhook platform: ${platform}` });
      return;
    }

    const appSecret = process.env.META_APP_SECRET?.trim() || '';
    if (!appSecret) {
      res.status(500).json({ error: 'META_APP_SECRET is not configured' });
      return;
    }

    const signature = req.header('x-hub-signature-256');
    const rawBody = req.rawBody;

    if (!rawBody || !verifyMetaSignature(rawBody, signature, appSecret)) {
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }

    const payload = req.body as MetaWebhookPayload;
    res.status(200).send('EVENT_RECEIVED');

    void processMetaSocialWebhook(platform, payload).catch((err) => {
      console.error(`[webhook:${platform}] Async processing failed:`, err);
    });
  };
}
