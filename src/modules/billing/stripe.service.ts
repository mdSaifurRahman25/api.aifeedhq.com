import Stripe from 'stripe';
import { AppError } from '../../core/errors.js';
import { PlanCode } from './billing.model.js';

let cachedStripeClient: Stripe | null = null;
let cachedStripeKey = '';

export function getStripeClient(): Stripe {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim() || '';
  if (!secretKey) {
    throw new AppError(
      'Stripe is not configured. Set STRIPE_SECRET_KEY in backend/.env.',
      400,
      'VALIDATION_ERROR',
    );
  }

  if (!cachedStripeClient || cachedStripeKey !== secretKey) {
    cachedStripeClient = new Stripe(secretKey);
    cachedStripeKey = secretKey;
  }

  return cachedStripeClient;
}

function resolveEnvStripePriceId(planCode: PlanCode, storedPriceId?: string): string {
  if (storedPriceId?.trim()) return storedPriceId.trim();
  const envKey = `STRIPE_PRICE_ID_${planCode.toUpperCase()}`;
  return process.env[envKey]?.trim() || '';
}

export async function createStripeCheckoutSession(params: {
  tenantId: string;
  merchantTransactionId: string;
  checkoutType?: 'subscription' | 'credit_topup';
  creditsGranted?: number;
  planCode: PlanCode;
  planName: string;
  amountUsd: number;
  storedStripePriceId?: string;
  customerEmail?: string;
  stripeCustomerId?: string;
  successUrl: string;
  cancelUrl: string;
}): Promise<{ checkoutUrl: string; sessionId: string }> {
  const stripe = getStripeClient();
  const isTopup = params.checkoutType === 'credit_topup';
  const configuredPriceId = isTopup
    ? ''
    : resolveEnvStripePriceId(params.planCode, params.storedStripePriceId);

  const lineItem: Stripe.Checkout.SessionCreateParams.LineItem = configuredPriceId
    ? { price: configuredPriceId, quantity: 1 }
    : {
        price_data: {
          currency: 'usd',
          unit_amount: Math.round(params.amountUsd * 100),
          ...(isTopup ? {} : { recurring: { interval: 'month' } }),
          product_data: {
            name: isTopup
              ? `AIFeedHQ ${params.creditsGranted || ''} Add-on Credits`.replace(/\s+/g, ' ').trim()
              : `AIFeedHQ ${params.planName} Plan`,
          },
        },
        quantity: 1,
      };

  const session = await stripe.checkout.sessions.create({
    mode: isTopup ? 'payment' : 'subscription',
    line_items: [lineItem],
    ...(params.stripeCustomerId
      ? { customer: params.stripeCustomerId }
      : params.customerEmail
        ? { customer_email: params.customerEmail }
        : {}),
    client_reference_id: params.tenantId,
    metadata: {
      tenantId: params.tenantId,
      merchantTransactionId: params.merchantTransactionId,
      planCode: params.planCode,
      checkoutType: isTopup ? 'credit_topup' : 'subscription',
    },
    ...(isTopup
      ? {}
      : {
          subscription_data: {
            metadata: {
              tenantId: params.tenantId,
              planCode: params.planCode,
            },
          },
        }),
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
  });

  if (!session.url) {
    throw new AppError(
      'Stripe did not return a checkout URL',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  return {
    checkoutUrl: session.url,
    sessionId: session.id,
  };
}

export async function createStripePortalSession(params: {
  stripeCustomerId: string;
  returnUrl: string;
}): Promise<{ portalUrl: string }> {
  const stripe = getStripeClient();
  const session = await stripe.billingPortal.sessions.create({
    customer: params.stripeCustomerId,
    return_url: params.returnUrl,
  });
  return { portalUrl: session.url };
}

/**
 * Verifies Stripe webhook signature against raw request body (`Stripe-Signature`).
 */
export function constructStripeWebhookEvent(
  rawBody: Buffer,
  signature: string | undefined,
): Stripe.Event {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim() || '';
  if (!webhookSecret) {
    throw new AppError(
      'STRIPE_WEBHOOK_SECRET is not configured',
      500,
      'INTERNAL_ERROR',
    );
  }
  if (!signature) {
    throw new AppError('Missing Stripe-Signature header', 401, 'UNAUTHORIZED');
  }

  const stripe = getStripeClient();
  try {
    return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid Stripe signature';
    throw new AppError(`Invalid Stripe webhook signature: ${msg}`, 401, 'UNAUTHORIZED');
  }
}
