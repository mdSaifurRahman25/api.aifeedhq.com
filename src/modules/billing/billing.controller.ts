import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { PaymentCheckoutType, PaymentProvider, PlanCode } from './billing.model.js';
import {
  buildBillingRedirectUrl,
  createBillingPortalUrl,
  getBillingSummary,
  initiateCheckout,
  listPublicPlans,
  previewCheckoutCoupon,
  processKelviqWebhook,
  processStripeWebhook,
  verifyAndCreditEpsTransaction,
  verifyAndCreditKelviqTransaction,
} from './billing.service.js';
import { getCreditLedgerOverview } from './credit.service.js';

export async function listPlansHandler(req: Request, res: Response): Promise<void> {
  try {
    const payload = await listPublicPlans();
    sendApiSuccess(req, res, payload);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load plans');
  }
}

export async function getBillingSummaryHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const summary = await getBillingSummary(req.tenant!.id);
    sendApiSuccess(req, res, summary);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load billing summary');
  }
}

export async function getCreditsOverviewHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 20);
    const data = await getCreditLedgerOverview(req.tenant!.id, page, limit);
    sendApiSuccess(req, res, data);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load credit wallet');
  }
}

export async function validateCouponHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      couponCode?: string;
      checkoutType?: PaymentCheckoutType;
      planCode?: PlanCode;
      packId?: string;
      currency?: 'BDT' | 'USD';
    };

    if (!body.couponCode?.trim()) {
      throw new AppError('couponCode is required', 400, 'VALIDATION_ERROR');
    }

    const preview = await previewCheckoutCoupon({
      tenantId: req.tenant!.id,
      checkoutType: body.checkoutType === 'credit_topup' ? 'credit_topup' : 'subscription',
      planCode: body.planCode,
      packId: body.packId,
      currency: body.currency === 'USD' ? 'USD' : 'BDT',
      couponCode: body.couponCode,
    });

    sendApiSuccess(req, res, { coupon: preview });
  } catch (err) {
    sendControllerError(res, err, 'Failed to validate coupon code');
  }
}

export async function createCheckoutHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      checkoutType?: PaymentCheckoutType;
      planCode?: PlanCode;
      packId?: string;
      provider?: PaymentProvider;
      currency?: 'BDT' | 'USD';
      couponCode?: string;
    };

    const checkoutType: PaymentCheckoutType =
      body.checkoutType === 'credit_topup' ? 'credit_topup' : 'subscription';

    if (!body.provider) {
      throw new AppError('provider ("eps" or "kelviq") is required', 400, 'VALIDATION_ERROR');
    }

    if (body.provider !== 'eps' && body.provider !== 'kelviq' && body.provider !== 'stripe') {
      throw new AppError(
        'Unsupported payment provider. Choose "eps" (BDT) or "kelviq" (USD).',
        400,
        'VALIDATION_ERROR',
      );
    }

    if (checkoutType === 'subscription' && !body.planCode) {
      throw new AppError('planCode is required for subscription checkout', 400, 'VALIDATION_ERROR');
    }
    if (checkoutType === 'credit_topup' && !body.packId) {
      throw new AppError('packId is required for credit top-up checkout', 400, 'VALIDATION_ERROR');
    }

    const checkout = await initiateCheckout({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      userEmail: req.auth!.user.email,
      userName: req.auth!.user.name,
      checkoutType,
      planCode: body.planCode,
      packId: body.packId,
      provider: body.provider,
      currency: body.currency,
      couponCode: body.couponCode,
    });

    sendApiSuccess(req, res, checkout, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to create checkout session');
  }
}

export async function createPortalHandler(req: Request, res: Response): Promise<void> {
  try {
    const portal = await createBillingPortalUrl(req.tenant!.id);
    sendApiSuccess(req, res, portal);
  } catch (err) {
    sendControllerError(res, err, 'Failed to open billing portal');
  }
}

export async function verifyEpsPaymentHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as { merchantTransactionId?: string };
    const txId =
      body.merchantTransactionId?.trim() ||
      (typeof req.query.merchantTransactionId === 'string'
        ? req.query.merchantTransactionId.trim()
        : '');

    if (!txId) {
      throw new AppError('merchantTransactionId is required', 400, 'VALIDATION_ERROR');
    }

    const result = await verifyAndCreditEpsTransaction(txId, req.tenant!.id);
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to verify EPS payment');
  }
}

export async function verifyKelviqPaymentHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as { merchantTransactionId?: string };
    const txId =
      body.merchantTransactionId?.trim() ||
      (typeof req.query.merchantTransactionId === 'string'
        ? req.query.merchantTransactionId.trim()
        : '');

    if (!txId) {
      throw new AppError('merchantTransactionId is required', 400, 'VALIDATION_ERROR');
    }

    const result = await verifyAndCreditKelviqTransaction(txId, req.tenant!.id);
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to verify Kelviq payment');
  }
}

export async function kelviqWebhookHandler(req: Request, res: Response): Promise<void> {
  try {
    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new AppError('Raw request body is required for Kelviq webhook', 400, 'VALIDATION_ERROR');
    }
    const headers: Record<string, string | undefined> = {
      'webhook-id': req.header('webhook-id'),
      'webhook-timestamp': req.header('webhook-timestamp'),
      'webhook-signature': req.header('webhook-signature'),
    };
    const result = await processKelviqWebhook(rawBody, headers);
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Kelviq webhook processing failed');
  }
}

function extractEpsMerchantTxId(req: Request): string {
  const q = req.query as Record<string, unknown>;
  const b = (req.body || {}) as Record<string, unknown>;
  const candidate =
    q.merchantTransactionId ||
    q.MerchantTransactionId ||
    b.merchantTransactionId ||
    b.MerchantTransactionId ||
    '';
  return typeof candidate === 'string' ? candidate.trim() : '';
}

export async function epsCallbackHandler(req: Request, res: Response): Promise<void> {
  const merchantTransactionId = extractEpsMerchantTxId(req);
  if (!merchantTransactionId) {
    res.redirect(buildBillingRedirectUrl('failed', 'missing'));
    return;
  }

  try {
    const result = await verifyAndCreditEpsTransaction(merchantTransactionId);
    res.redirect(
      buildBillingRedirectUrl(
        result.verified ? 'success' : 'failed',
        merchantTransactionId,
      ),
    );
  } catch {
    res.redirect(buildBillingRedirectUrl('failed', merchantTransactionId));
  }
}

export async function epsIpnHandler(req: Request, res: Response): Promise<void> {
  try {
    const merchantTransactionId = extractEpsMerchantTxId(req);
    if (!merchantTransactionId) {
      throw new AppError('merchantTransactionId is required', 400, 'VALIDATION_ERROR');
    }
    const result = await verifyAndCreditEpsTransaction(merchantTransactionId);
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'EPS IPN verification failed');
  }
}

export async function stripeWebhookHandler(req: Request, res: Response): Promise<void> {
  try {
    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new AppError('Raw request body is required for Stripe webhook', 400, 'VALIDATION_ERROR');
    }
    const signature = req.header('stripe-signature');
    const result = await processStripeWebhook(rawBody, signature);
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Stripe webhook processing failed');
  }
}
