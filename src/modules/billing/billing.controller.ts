import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { PaymentProvider, PlanCode, PurchaseType } from './billing.model.js';
import {
  buildBillingRedirectUrl,
  createBillingPortalUrl,
  getBillingSummary,
  initiateCheckout,
  listPublicPlans,
  processStripeWebhook,
  verifyAndCreditEpsTransaction,
} from './billing.service.js';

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

export async function createCheckoutHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      purchaseType?: PurchaseType;
      planCode?: PlanCode;
      packCode?: string;
      provider?: PaymentProvider;
      currency?: 'BDT' | 'USD';
    };

    const isTopup = body.purchaseType === 'topup' || Boolean(body.packCode);
    if (!body.provider || (!isTopup && !body.planCode) || (isTopup && !body.packCode)) {
      throw new AppError(
        'Provide provider ("eps" or "stripe") along with planCode or top-up packCode',
        400,
        'VALIDATION_ERROR',
      );
    }

    if (body.provider !== 'eps' && body.provider !== 'stripe') {
      throw new AppError(
        'Unsupported payment provider. Choose "eps" (BDT) or "stripe" (USD).',
        400,
        'VALIDATION_ERROR',
      );
    }

    const checkout = await initiateCheckout({
      tenantId: req.tenant!.id,
      userEmail: req.auth!.user.email,
      userName: req.auth!.user.name,
      purchaseType: isTopup ? 'topup' : 'subscription',
      planCode: body.planCode,
      packCode: body.packCode,
      provider: body.provider,
      currency: body.currency,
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
    sendControllerError(res, err, 'Failed to open Stripe billing portal');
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
    sendControllerError(res, err, 'Stripe webhook handling failed');
  }
}
