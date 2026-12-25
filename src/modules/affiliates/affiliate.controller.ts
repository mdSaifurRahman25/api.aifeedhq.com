import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import {
  captureReferralAttribution,
  getAffiliateOverview,
  joinAffiliateProgram,
  requestAffiliateWithdrawal,
} from './affiliate.service.js';
import { WithdrawalMethod } from './affiliate.model.js';

export async function getAffiliateOverviewHandler(req: Request, res: Response): Promise<void> {
  try {
    const commPage = Number(req.query.commPage || 1);
    const wdPage = Number(req.query.wdPage || 1);
    const limit = Number(req.query.limit || 15);
    const overview = await getAffiliateOverview(req.auth!.user.id, {
      commPage,
      wdPage,
      limit,
    });
    sendApiSuccess(req, res, overview);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load affiliate overview');
  }
}

export async function joinAffiliateHandler(req: Request, res: Response): Promise<void> {
  try {
    const aff = await joinAffiliateProgram({
      userId: req.auth!.user.id,
      tenantId: req.tenant?.id || '',
      userName: req.auth!.user.name,
    });
    sendApiSuccess(
      req,
      res,
      {
        affiliate: {
          id: aff._id.toString(),
          referralCode: aff.referralCode,
          status: aff.status,
          commissionPercent: aff.commissionPercent,
        },
      },
      201,
    );
  } catch (err) {
    sendControllerError(res, err, 'Failed to join affiliate program');
  }
}

export async function captureReferralHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as { referralCode?: string };
    const code = body.referralCode?.trim() || '';
    if (!code) {
      sendApiSuccess(req, res, { captured: false });
      return;
    }
    const result = await captureReferralAttribution({
      referralCode: code,
      referredUserId: req.auth!.user.id,
      referredTenantId: req.tenant?.id || '',
    });
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to capture referral');
  }
}

export async function requestWithdrawalHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      method?: WithdrawalMethod;
      details?: {
        bkashNumber?: string;
        accountName?: string;
        accountNumber?: string;
        bankName?: string;
        branch?: string;
      };
    };

    if (body.method !== 'bkash' && body.method !== 'bank') {
      throw new AppError('method must be "bkash" or "bank"', 400, 'VALIDATION_ERROR');
    }

    const withdrawal = await requestAffiliateWithdrawal({
      userId: req.auth!.user.id,
      method: body.method,
      details: body.details || {},
    });

    sendApiSuccess(
      req,
      res,
      {
        withdrawal: {
          id: withdrawal._id.toString(),
          amountBdt: withdrawal.amountBdt,
          method: withdrawal.method,
          status: withdrawal.status,
          commissionCount: withdrawal.commissionCount,
          requestedAt: withdrawal.requestedAt,
        },
      },
      201,
    );
  } catch (err) {
    sendControllerError(res, err, 'Failed to submit withdrawal request');
  }
}
