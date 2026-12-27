import crypto from 'node:crypto';
import { Request, Response } from 'express';
import { SocialPlatform } from '../../channels/types.js';
import { verifyMetaSignature } from '../../core/metaWebhook.js';
import {
  MetaWebhookPayload,
  processMetaSocialWebhook,
  processTikTokWebhook,
  TikTokWebhookPayload,
  verifyMetaWebhookSubscribeToken,
} from './webhooks.service.js';

function verifyTikTokSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  clientSecret: string,
): boolean {
  if (!signatureHeader || !clientSecret) return false;
  let timestamp = '';
  let signatureHex = '';
  for (const part of signatureHeader.split(',')) {
    const [k, v] = part.trim().split('=');
    if (k === 't') timestamp = v || '';
    if (k === 's') signatureHex = v || '';
  }
  if (!timestamp || !signatureHex) return false;

  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
  const expected = crypto
    .createHmac('sha256', clientSecret)
    .update(signedPayload, 'utf8')
    .digest('hex');

  const sigBuf = Buffer.from(signatureHex, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
}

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

  res
    .type('text/plain; charset=utf-8')
    .status(200)
    .send(typeof challenge === 'string' ? challenge : '');
}

export function receiveSocialWebhookHandler(platformOverride?: SocialPlatform) {
  return (req: Request, res: Response): void => {
    const platform = (
      platformOverride ||
      String(req.params.platform || 'facebook').toLowerCase()
    ) as SocialPlatform;

    if (platform === 'tiktok') {
      const secret = process.env.TIKTOK_CLIENT_SECRET?.trim() || '';
      if (!secret) {
        res.status(500).json({ error: 'TIKTOK_CLIENT_SECRET is not configured' });
        return;
      }
      const sigHeader = req.header('tiktok-signature');
      const rawBody = req.rawBody;
      if (!rawBody || !verifyTikTokSignature(rawBody, sigHeader, secret)) {
        res.status(401).json({ error: 'Invalid TikTok webhook signature' });
        return;
      }

      const payload = req.body as TikTokWebhookPayload;
      res.status(200).send('EVENT_RECEIVED');
      void processTikTokWebhook(payload).catch((err) => {
        console.error('[webhook:tiktok] Async processing failed:', err);
      });
      return;
    }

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
      console.warn(
        `[webhook:${platform}] Rejected POST: invalid or missing X-Hub-Signature-256`,
      );
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }

    const payload = req.body as MetaWebhookPayload;
    console.info(
      `[webhook:${platform}] Verified event received: object=${payload.object || 'unknown'}, entries=${Array.isArray(payload.entry) ? payload.entry.length : 0}`,
    );
    res.status(200).send('EVENT_RECEIVED');

    void processMetaSocialWebhook(platform, payload).catch((err) => {
      console.error(`[webhook:${platform}] Async processing failed:`, err);
    });
  };
}
