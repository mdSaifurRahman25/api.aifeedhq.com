import crypto from 'node:crypto';
import Stripe from 'stripe';
import { getAllowedOrigins } from '../../config/env.js';
import { AppError } from '../../core/errors.js';
import { Tenant } from '../tenants/tenants.model.js';
import {
  PaymentProvider,
  PaymentTransaction,
  Plan,
  PlanCode,
  PurchaseType,
  Subscription,
  UsageLedger,
} from './billing.model.js';
import {
  serializeBillingSummaryResponse,
  serializeCheckout,
  serializePlanList,
} from './billing.view.js';
import { initializeEpsPayment, verifyEpsTransaction } from './eps.service.js';
import {
  addTenantBonusCredits,
  DEFAULT_TOPUP_PACKS,
  ensureDefaultPlans,
  ensureTenantBillingState,
  findTopupPack,
  getCurrentPeriodKey,
} from './quota.service.js';
import {
  constructStripeWebhookEvent,
  createStripeCheckoutSession,
  createStripePortalSession,
} from './stripe.service.js';

function getPrimaryFrontendUrl(): string {
  return getAllowedOrigins()[0] || 'http://localhost:3000';
}

function getBackendPublicUrl(): string {
  return (
    process.env.BACKEND_URL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim() ||
    `http://localhost:${Number(process.env.PORT) || 5000}`
  ).replace(/\/+$/, '');
}

export async function listPublicPlans() {
  await ensureDefaultPlans();
  const plans = await Plan.find({ isActive: true }).sort({ priceUsd: 1 });
  return serializePlanList(
    plans,
    DEFAULT_TOPUP_PACKS.filter((pack) => pack.isActive),
  );
}

export async function getBillingSummary(tenantId: string) {
  const { plan, subscription, ledger } = await ensureTenantBillingState(tenantId);
  const transactions = await PaymentTransaction.find({ tenantId })
    .sort({ createdAt: -1 })
    .limit(20);

  return serializeBillingSummaryResponse({
    plan,
    subscription,
    ledger,
    transactions,
  });
}

export async function initiateCheckout(params: {
  tenantId: string;
  userEmail?: string;
  userName?: string;
  purchaseType?: PurchaseType;
  planCode?: PlanCode;
  packCode?: string;
  provider: PaymentProvider;
  currency?: 'BDT' | 'USD';
}) {
  await ensureDefaultPlans();

  const tenant = await Tenant.findById(params.tenantId);
  if (!tenant) {
    throw new AppError('Organization not found', 404, 'NOT_FOUND');
  }

  const { subscription } = await ensureTenantBillingState(params.tenantId);
  const purchaseType: PurchaseType =
    params.purchaseType === 'topup' || Boolean(params.packCode) ? 'topup' : 'subscription';
  const currency: 'BDT' | 'USD' = params.provider === 'eps' ? 'BDT' : 'USD';

  let resolvedPlanCode: PlanCode = 'free';
  let productTitle = '';
  let amount = 0;
  let stripePriceId = '';
  let topupPackCode = '';
  let topupPostCredits = 0;
  let topupReplyCredits = 0;

  if (purchaseType === 'topup') {
    const pack = params.packCode ? findTopupPack(params.packCode) : undefined;
    if (!pack) {
      throw new AppError(
        `Top-up pack "${params.packCode || ''}" not found`,
        404,
        'NOT_FOUND',
      );
    }
    resolvedPlanCode = subscription.planCode || 'free';
    productTitle = `AIFeedHQ ${pack.name} (+${pack.postCredits} Posts, +${pack.replyCredits} Replies)`;
    amount = currency === 'BDT' ? pack.priceBdt : pack.priceUsd;
    topupPackCode = pack.code;
    topupPostCredits = pack.postCredits;
    topupReplyCredits = pack.replyCredits;
  } else {
    if (!params.planCode || params.planCode === 'free') {
      throw new AppError('Free plan does not require checkout', 400, 'VALIDATION_ERROR');
    }

    const plan = await Plan.findOne({ code: params.planCode, isActive: true });
    if (!plan) {
      throw new AppError(`Plan "${params.planCode}" not found`, 404, 'NOT_FOUND');
    }
    resolvedPlanCode = plan.code;
    productTitle = `AIFeedHQ ${plan.name} (Monthly)`;
    amount = currency === 'BDT' ? plan.priceBdt : plan.priceUsd;
    stripePriceId = plan.stripePriceId;
  }

  const merchantTransactionId = `AIF_${Date.now()}_${crypto
    .randomBytes(4)
    .toString('hex')
    .toUpperCase()}`;

  const tx = await PaymentTransaction.create({
    tenantId: params.tenantId,
    provider: params.provider,
    purchaseType,
    merchantTransactionId,
    providerTransactionId: '',
    planCode: resolvedPlanCode,
    topupPackCode,
    topupPostCredits,
    topupReplyCredits,
    amount,
    currency,
    status: 'initiated',
  });

  const frontendBase = getPrimaryFrontendUrl();
  const backendBase = getBackendPublicUrl();

  if (params.provider === 'eps') {
    const successUrl = `${backendBase}/api/v1/billing/eps/callback?merchantTransactionId=${encodeURIComponent(
      merchantTransactionId,
    )}`;
    const failUrl = `${frontendBase}/billing?payment=failed&tx=${encodeURIComponent(
      merchantTransactionId,
    )}`;
    const cancelUrl = `${frontendBase}/billing?payment=cancelled&tx=${encodeURIComponent(
      merchantTransactionId,
    )}`;

    try {
      const epsRes = await initializeEpsPayment({
        merchantTransactionId,
        amount,
        customerName: params.userName || tenant.name,
        customerEmail: params.userEmail || tenant.billingEmail || 'billing@aifeedhq.com',
        productName: productTitle,
        successUrl,
        failUrl,
        cancelUrl,
      });

      if (epsRes.epsTransactionId) {
        tx.providerTransactionId = epsRes.epsTransactionId;
        await tx.save();
      }

      return serializeCheckout({
        checkoutUrl: epsRes.redirectUrl,
        merchantTransactionId,
        provider: 'eps',
        amount,
        currency,
      });
    } catch (err) {
      tx.status = 'failed';
      await tx.save();
      throw err;
    }
  }

  // Stripe USD checkout (subscription plan or one-time credit top-up pack)
  try {
    const stripeRes = await createStripeCheckoutSession({
      tenantId: params.tenantId,
      merchantTransactionId,
      purchaseType,
      planCode: resolvedPlanCode,
      planName: productTitle.replace(/^AIFeedHQ\s+/i, ''),
      topupPackCode: topupPackCode || undefined,
      amountUsd: amount,
      storedStripePriceId: stripePriceId || undefined,
      customerEmail: params.userEmail || tenant.billingEmail || undefined,
      stripeCustomerId: subscription.stripeCustomerId || undefined,
      successUrl: `${frontendBase}/billing?payment=success&provider=stripe&tx=${encodeURIComponent(
        merchantTransactionId,
      )}`,
      cancelUrl: `${frontendBase}/billing?payment=cancelled&provider=stripe&tx=${encodeURIComponent(
        merchantTransactionId,
      )}`,
    });

    tx.providerTransactionId = stripeRes.sessionId;
    await tx.save();

    return serializeCheckout({
      checkoutUrl: stripeRes.checkoutUrl,
      merchantTransactionId,
      provider: 'stripe',
      amount,
      currency,
    });
  } catch (err) {
    tx.status = 'failed';
    await tx.save();
    throw err;
  }
}

export async function createBillingPortalUrl(tenantId: string): Promise<{ portalUrl: string }> {
  const { subscription } = await ensureTenantBillingState(tenantId);
  if (!subscription.stripeCustomerId) {
    throw new AppError(
      'No Stripe billing customer is linked to this organization yet.',
      400,
      'VALIDATION_ERROR',
    );
  }
  const frontendBase = getPrimaryFrontendUrl();
  return createStripePortalSession({
    stripeCustomerId: subscription.stripeCustomerId,
    returnUrl: `${frontendBase}/billing`,
  });
}

/**
 * Atomically and idempotently credits a verified payment to the tenant's `Subscription` and `UsageLedger`.
 * Only the single caller transitioning `PaymentTransaction.status` -> `'succeeded'` activates/extends the plan.
 */
export async function creditVerifiedPayment(params: {
  merchantTransactionId: string;
  provider: PaymentProvider;
  providerTransactionId: string;
  paidAmount: number;
  paidCurrency: 'BDT' | 'USD';
  rawMeta: Record<string, unknown>;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  periodStart?: Date;
  periodEnd?: Date;
}): Promise<{ alreadyCredited: boolean; tenantId: string; planCode: PlanCode }> {
  const existing = await PaymentTransaction.findOne({
    merchantTransactionId: params.merchantTransactionId,
  });

  if (!existing) {
    throw new AppError(
      `Payment transaction ${params.merchantTransactionId} not found`,
      404,
      'NOT_FOUND',
    );
  }

  if (existing.status === 'succeeded') {
    return {
      alreadyCredited: true,
      tenantId: existing.tenantId,
      planCode: existing.planCode,
    };
  }

  // Verify amount and currency match stored transaction before crediting
  if (
    existing.currency !== params.paidCurrency ||
    Math.abs(existing.amount - params.paidAmount) > 0.01
  ) {
    throw new AppError(
      `Payment amount/currency mismatch (expected ${existing.amount} ${existing.currency}, got ${params.paidAmount} ${params.paidCurrency})`,
      400,
      'VALIDATION_ERROR',
    );
  }

  const now = new Date();
  const transitioned = await PaymentTransaction.findOneAndUpdate(
    { _id: existing._id, status: { $ne: 'succeeded' } },
    {
      $set: {
        status: 'succeeded',
        providerTransactionId: params.providerTransactionId || existing.providerTransactionId,
        rawVerifiedMeta: params.rawMeta,
        creditedAt: now,
      },
    },
    { returnDocument: 'after' },
  );

  if (!transitioned) {
    return {
      alreadyCredited: true,
      tenantId: existing.tenantId,
      planCode: existing.planCode,
    };
  }

  if (transitioned.purchaseType === 'topup') {
    await addTenantBonusCredits({
      tenantId: transitioned.tenantId,
      addPosts: transitioned.topupPostCredits,
      addReplies: transitioned.topupReplyCredits,
    });

    if (params.stripeCustomerId) {
      await Subscription.findOneAndUpdate(
        { tenantId: transitioned.tenantId },
        { $set: { stripeCustomerId: params.stripeCustomerId } },
      );
    }

    return {
      alreadyCredited: false,
      tenantId: transitioned.tenantId,
      planCode: transitioned.planCode,
    };
  }

  await ensureDefaultPlans();
  const plan = await Plan.findOne({ code: transitioned.planCode });
  if (!plan) {
    throw new AppError('Plan not found during payment crediting', 500, 'INTERNAL_ERROR');
  }

  const periodStart = params.periodStart || now;
  const periodEnd =
    params.periodEnd || new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

  await Subscription.findOneAndUpdate(
    { tenantId: transitioned.tenantId },
    {
      $set: {
        planCode: plan.code,
        status: 'active',
        provider: params.provider,
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
        cancelAtPeriodEnd: false,
        ...(params.stripeCustomerId ? { stripeCustomerId: params.stripeCustomerId } : {}),
        ...(params.stripeSubscriptionId
          ? { stripeSubscriptionId: params.stripeSubscriptionId }
          : {}),
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  const periodKey = getCurrentPeriodKey(now);
  const existingLedger = await UsageLedger.findOne({
    tenantId: transitioned.tenantId,
    periodKey,
  });
  const bonusPosts = existingLedger?.bonusPostCredits || 0;
  const bonusReplies = existingLedger?.bonusReplyCredits || 0;

  await UsageLedger.findOneAndUpdate(
    { tenantId: transitioned.tenantId, periodKey },
    {
      $set: {
        postLimit: plan.monthlyPostLimit + bonusPosts,
        replyLimit: plan.monthlyReplyLimit + bonusReplies,
      },
      $setOnInsert: {
        tenantId: transitioned.tenantId,
        periodKey,
        postsUsed: 0,
        repliesUsed: 0,
        bonusPostCredits: 0,
        bonusReplyCredits: 0,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  return {
    alreadyCredited: false,
    tenantId: transitioned.tenantId,
    planCode: plan.code,
  };
}

/**
 * Verifies an EPS transaction directly with EPS server API and credits idempotently.
 */
export async function verifyAndCreditEpsTransaction(
  merchantTransactionId: string,
  expectedTenantId?: string,
) {
  const tx = await PaymentTransaction.findOne({ merchantTransactionId });
  if (!tx) {
    throw new AppError('Transaction not found', 404, 'NOT_FOUND');
  }
  if (expectedTenantId && tx.tenantId !== expectedTenantId) {
    throw new AppError('Transaction does not belong to this organization', 403, 'FORBIDDEN');
  }
  if (tx.status === 'succeeded') {
    return {
      verified: true,
      alreadyCredited: true,
      status: 'succeeded',
      merchantTransactionId,
    };
  }

  const verification = await verifyEpsTransaction(merchantTransactionId);
  if (!verification.verifiedSuccess) {
    await PaymentTransaction.findOneAndUpdate(
      { _id: tx._id, status: { $ne: 'succeeded' } },
      {
        $set: {
          status: 'failed',
          rawVerifiedMeta: verification.raw,
        },
      },
    );
    return {
      verified: false,
      alreadyCredited: false,
      status: verification.statusText || 'failed',
      merchantTransactionId,
    };
  }

  const credited = await creditVerifiedPayment({
    merchantTransactionId,
    provider: 'eps',
    providerTransactionId: verification.epsTransactionId || merchantTransactionId,
    paidAmount: verification.totalAmount,
    paidCurrency: 'BDT',
    rawMeta: verification.raw,
  });

  return {
    verified: true,
    alreadyCredited: credited.alreadyCredited,
    status: 'succeeded',
    merchantTransactionId,
  };
}

/**
 * Processes verified Stripe webhook events (`checkout.session.completed`, `invoice.paid`, subscription updates).
 */
export async function processStripeWebhook(
  rawBody: Buffer,
  signature: string | undefined,
): Promise<{ received: true; eventType: string }> {
  const event = constructStripeWebhookEvent(rawBody, signature);

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as Stripe.Checkout.Session;
    const merchantTransactionId = session.metadata?.merchantTransactionId || '';
    const amountTotal =
      typeof session.amount_total === 'number' ? session.amount_total / 100 : 0;

    if (merchantTransactionId && session.payment_status === 'paid') {
      await creditVerifiedPayment({
        merchantTransactionId,
        provider: 'stripe',
        providerTransactionId: session.id,
        paidAmount: amountTotal,
        paidCurrency: 'USD',
        rawMeta: { eventId: event.id, type: event.type },
        stripeCustomerId:
          typeof session.customer === 'string' ? session.customer : undefined,
        stripeSubscriptionId:
          typeof session.subscription === 'string' ? session.subscription : undefined,
      });
    }
  } else if (event.type === 'invoice.paid') {
    const invoice = event.data.object as Stripe.Invoice & {
      subscription?: string | { id?: string } | null;
      subscription_details?: { metadata?: Record<string, string> } | null;
    };
    const subId =
      typeof invoice.subscription === 'string'
        ? invoice.subscription
        : invoice.subscription?.id || '';
    const subMeta = invoice.subscription_details?.metadata || invoice.metadata || {};
    const merchantTransactionId = subMeta.merchantTransactionId || '';
    const amountPaid =
      typeof invoice.amount_paid === 'number' ? invoice.amount_paid / 100 : 0;

    if (merchantTransactionId) {
      await creditVerifiedPayment({
        merchantTransactionId,
        provider: 'stripe',
        providerTransactionId: invoice.id || event.id,
        paidAmount: amountPaid,
        paidCurrency: 'USD',
        rawMeta: { eventId: event.id, type: event.type, invoiceId: invoice.id },
        stripeCustomerId:
          typeof invoice.customer === 'string' ? invoice.customer : undefined,
        stripeSubscriptionId: subId || undefined,
      });
    } else if (subId) {
      // Recurring renewal on an existing Stripe subscription
      const existingSub = await Subscription.findOne({ stripeSubscriptionId: subId });
      if (existingSub) {
        const plan = await Plan.findOne({ code: existingSub.planCode });
        const now = new Date();
        existingSub.status = 'active';
        existingSub.currentPeriodStart = now;
        existingSub.currentPeriodEnd = new Date(
          now.getTime() + 30 * 24 * 60 * 60 * 1000,
        );
        await existingSub.save();

        if (plan) {
          const periodKey = getCurrentPeriodKey(now);
          const existingLedger = await UsageLedger.findOne({
            tenantId: existingSub.tenantId,
            periodKey,
          });
          const bonusPosts = existingLedger?.bonusPostCredits || 0;
          const bonusReplies = existingLedger?.bonusReplyCredits || 0;
          await UsageLedger.findOneAndUpdate(
            { tenantId: existingSub.tenantId, periodKey },
            {
              $set: {
                postLimit: plan.monthlyPostLimit + bonusPosts,
                replyLimit: plan.monthlyReplyLimit + bonusReplies,
              },
              $setOnInsert: {
                tenantId: existingSub.tenantId,
                periodKey,
                postsUsed: 0,
                repliesUsed: 0,
                bonusPostCredits: 0,
                bonusReplyCredits: 0,
              },
            },
            { upsert: true },
          );
        }
      }
    }
  } else if (event.type === 'customer.subscription.deleted') {
    const stripeSub = event.data.object as Stripe.Subscription;
    await Subscription.findOneAndUpdate(
      { stripeSubscriptionId: stripeSub.id },
      { $set: { status: 'cancelled', planCode: 'free' } },
    );
  } else if (event.type === 'customer.subscription.updated') {
    const stripeSub = event.data.object as Stripe.Subscription;
    const mappedStatus =
      stripeSub.status === 'active'
        ? 'active'
        : stripeSub.status === 'past_due'
          ? 'past_due'
          : stripeSub.status === 'canceled'
            ? 'cancelled'
            : undefined;
    if (mappedStatus) {
      await Subscription.findOneAndUpdate(
        { stripeSubscriptionId: stripeSub.id },
        {
          $set: {
            status: mappedStatus,
            cancelAtPeriodEnd: Boolean(stripeSub.cancel_at_period_end),
          },
        },
      );
    }
  }

  return { received: true, eventType: event.type };
}

export function buildBillingRedirectUrl(status: 'success' | 'failed', txId: string): string {
  const frontendBase = getPrimaryFrontendUrl();
  return `${frontendBase}/billing?payment=${status}&provider=eps&tx=${encodeURIComponent(txId)}`;
}
