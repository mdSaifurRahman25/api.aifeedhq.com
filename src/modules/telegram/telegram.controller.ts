import { Request, Response } from 'express';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { findPlatformUserById } from '../../core/userLookup.js';
import {
  getTelegramVerificationStatus,
  handleTelegramWebhookUpdate,
  startTelegramVerification,
} from './telegram.service.js';

export async function getTelegramStatusHandler(req: Request, res: Response): Promise<void> {
  try {
    const status = await getTelegramVerificationStatus({
      userId: req.auth!.user.id,
      tenantId: req.tenant!.id,
      email: req.auth!.user.email,
    });
    sendApiSuccess(req, res, status);
  } catch (err) {
    sendControllerError(res, err, 'Failed to check Telegram verification status');
  }
}

export async function startTelegramVerificationHandler(req: Request, res: Response): Promise<void> {
  try {
    const payload = await startTelegramVerification({
      userId: req.auth!.user.id,
      tenantId: req.tenant!.id,
      email: req.auth!.user.email,
    });
    sendApiSuccess(req, res, payload, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to start Telegram verification');
  }
}

export async function telegramWebhookHandler(req: Request, res: Response): Promise<void> {
  try {
    const secretHeader = req.header('x-telegram-bot-api-secret-token');
    const result = await handleTelegramWebhookUpdate({
      secretHeader,
      update: (req.body || {}) as Record<string, unknown>,
      emailLookup: async (userId) => {
        const u = await findPlatformUserById(userId);
        return u?.email || '';
      },
    });
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Telegram webhook failed');
  }
}
