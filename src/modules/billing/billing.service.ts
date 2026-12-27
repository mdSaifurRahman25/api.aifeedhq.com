import crypto from 'node:crypto';
import Stripe from 'stripe';
import { getAllowedOrigins } from '../../config/env.js';
import { AppError } from '../../core/errors.js';
import { recordAffiliateCommissionForPayment } from '../affiliates/affiliate.service.js';
import {
  recordCouponRedemptionIfNeeded,
  validateAndCalculateCoupon,
} from '../affiliates/coupon.service.js';
import { Tenant } from '../tenants/tenants.model.js';
import {
  PaymentCheckoutType,
  PaymentProvider,
  PaymentTransaction,
  Plan,
  PlanCode,
  Subscription,
  UsageLedger,
} from './billing.model.js';
import {
  serializeBillingSummaryResponse,
  serializeCheckout,
  serializePlanList,
} from './billing.view.js';
import {
  buildTopupPacksForPlan,
  getTenantCreditWallet,
  grantPoolCredits,
  grantSubscriptionCreditsOnRenewal,
} from './credit.service.js';
import { initializeEpsPayment, verifyEpsTransaction } from './eps.service.js';
import {
  createKelviqCheckoutSession,
  isKelviqConfigured,
  retrieveKelviqCheckoutSession,
  verifyKelviqWebhookSignature,
} from './kelviq.service.js';
import {
  ensureDefaultPlans,
  ensureTenantBillingState,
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

function isEpsConfigured(): boolean {
  return Boolean(
    process.env.EPS_USERNAME?.trim() &&
      process.env.EPS_PASSWORD?.trim() &&
      process.env.EPS_HASH_KEY?.trim() &&
      process.env.EPS_MERCHANT_ID?.trim() &&
      process.env.EPS_STORE_ID?.trim(),
  );
}

export async function listPublicPlans() {
  await ensureDefaultPlans();
  const plans = await Plan.find({ isActive: true }).sort({ priceUsd: 1 });
  return serializePlanList(plans);
}

export async function getBillingSummary(tenantId: string) {
  const [{ plan, subscription, ledger }, walletData, transactions] = await Promise.all([
    ensureTenantBillingState(tenantId),
    getTenantCreditWallet(tenantId),
    PaymentTransaction.find({ tenantId }).sort({ createdAt: -1 }).limit(20),
  ]);

  const topupPacks = buildTopupPacksForPlan(plan);

  return serializeBillingSummaryResponse({
    plan,
    subscription,
    ledger,
    transactions,
    wallet: {
      subscriptionCredits: walletData.wallet.subscriptionCredits || 0,
      topupCredits: walletData.wallet.topupCredits || 0,
      totalBalance: walletData.totalBalance,
      subscriptionExpiresAt: walletData.wallet.subscriptionExpiresAt,
      totalCredited: walletData.wallet.totalCredited || 0,
      totalSpent: walletData.wallet.totalSpent || 0,
    },
    topupPacks,
    providers: {
      eps: isEpsConfigured(),
      kelviq: isKelviqConfigured(),
    },
  });
}

export async function previewCheckoutCoupon(params: {
  tenantId: string;
  checkoutType: PaymentCheckoutType;
  planCode?: PlanCode;
  packId?: string;
  currency: 'BDT' | 'USD';
  couponCode: string;
}) {
  await ensureDefaultPlans();
  const { plan } = await ensureTenantBillingState(params.tenantId);

  let originalAmount = 0;
  if (params.checkoutType === 'credit_topup') {
    const packs = buildTopupPacksForPlan(plan);
    const pack = packs.find((p) => p.packId === params.packId);
    if (!pack) {
      throw new AppError('Invalid top-up pack selected', 400, 'VALIDATION_ERROR');
    }
    originalAmount = params.currency === 'BDT' ? pack.priceBdt : pack.priceUsd;
  } else {
    const targetPlan = await Plan.findOne({ code: params.planCode, isActive: true });
    if (!targetPlan || targetPlan.code === 'free') {
      throw new AppError('Valid paid plan is required', 400, 'VALIDATION_ERROR');
    }
    originalAmount = params.currency === 'BDT' ? targetPlan.priceBdt : targetPlan.priceUsd;
  }

  return validateAndCalculateCoupon({
    code: params.couponCode,
    originalAmount,
    currency: params.currency,
  });
}

export async function initiateCheckout(params: {
  tenantId: string;
  userId?: string;
  userEmail?: string;
  userName?: string;
  checkoutType?: PaymentCheckoutType;
  planCode?: PlanCode;
  packId?: string;
  provider: PaymentProvider;
  currency?: 'BDT' | 'USD';
  couponCode?: string;
}) {
  await ensureDefaultPlans();

  const checkoutType: PaymentCheckoutType = params.checkoutType || 'subscription';
  const currency: 'BDT' | 'USD' = params.provider === 'eps' ? 'BDT' : 'USD';

  const tenant = await Tenant.findById(params.tenantId);
  if (!tenant) {
    throw new AppError('Organization not found', 404, 'NOT_FOUND');
  }

  const { plan: activePlan, subscription } = await ensureTenantBillingState(params.tenantId);

  let targetPlan = activePlan;
  let originalAmount = 0;
  let creditsGranted = 0;
  let productName = '';
  let storedKelviqPlanId = '';
  let storedStripePriceId = '';

  if (checkoutType === 'credit_topup') {
    if (subscription.status !== 'active' || activePlan.code === 'free') {
      throw new AppError(
        'An active paid monthly subscription is required to purchase Add-on Credit Packs.',
        402,
        'VALIDATION_ERROR',
      );
    }
    const packs = buildTopupPacksForPlan(activePlan);
    const pack = packs.find((p) => p.packId === params.packId);
    if (!pack) {
      throw new AppError('Selected add-on credit pack not found', 400, 'VALIDATION_ERROR');
    }
    originalAmount = currency === 'BDT' ? pack.priceBdt : pack.priceUsd;
    creditsGranted = pack.credits;
    productName = `AIFeedHQ ${pack.name} (${activePlan.name} Rate)`;
  } else {
    if (!params.planCode || params.planCode === 'free') {
      throw new AppError('Free plan does not require checkout', 400, 'VALIDATION_ERROR');
    }
    const found = await Plan.findOne({ code: params.planCode, isActive: true });
    if (!found) {
      throw new AppError(`Plan "${params.planCode}" not found`, 404, 'NOT_FOUND');
    }
    targetPlan = found;
    originalAmount = currency === 'BDT' ? targetPlan.priceBdt : targetPlan.priceUsd;
    creditsGranted = targetPlan.monthlyCredits || 0;
    productName = `AIFeedHQ ${targetPlan.name} (Monthly)`;
    storedKelviqPlanId = targetPlan.kelviqPlanId || '';
    storedStripePriceId = targetPlan.stripePriceId || '';
  }

  let finalAmount = originalAmount;
  let discountAmount = 0;
  let couponId = '';
  let couponCode = '';

  if (params.couponCode?.trim()) {
    const preview = await validateAndCalculateCoupon({
      code: params.couponCode,
      originalAmount,
      currency,
    });
    finalAmount = preview.finalAmount;
    discountAmount = preview.discountAmount;
    couponId = preview.couponId;
    couponCode = preview.code;
  }

  const merchantTransactionId = `AIF_${Date.now()}_${crypto
    .randomBytes(4)
    .toString('hex')
    .toUpperCase()}`;

  const tx = await PaymentTransaction.create({
    tenantId: params.tenantId,
    userId: params.userId || '',
    provider: params.provider,
    checkoutType,
    merchantTransactionId,
    providerTransactionId: '',
    planCode: targetPlan.code,
    creditsGranted,
    originalAmount,
    discountAmount,
    couponId,
    couponCode,
    amount: finalAmount,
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
        amount: finalAmount,
        customerName: params.userName || tenant.name,
        customerEmail: params.userEmail || tenant.billingEmail || 'billing@aifeedhq.com',
        productName,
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
        checkoutType,
        amount: finalAmount,
        originalAmount,
        discountAmount,
        couponCode,
        creditsGranted,
        currency,
      });
    } catch (err) {
      tx.status = 'failed';
      await tx.save();
      throw err;
    }
  }

  if (params.provider === 'kelviq') {
    try {
      const kelviqRes = await createKelviqCheckoutSession({
        tenantId: params.tenantId,
        merchantTransactionId,
        planCode: checkoutType === 'credit_topup' ? 'topup' : targetPlan.code,
        storedKelviqPlanId,
        amountUsd: finalAmount,
        isCustomAmount: checkoutType === 'credit_topup' || discountAmount > 0,
        isRecurringMonthly: checkoutType === 'subscription',
        customerEmail: params.userEmail || tenant.billingEmail || undefined,
        customerName: params.userName || tenant.name,
        successUrl: `${frontendBase}/billing?payment=pending&provider=kelviq&tx=${encodeURIComponent(
          merchantTransactionId,
        )}`,
      });

      tx.providerTransactionId = kelviqRes.sessionId;
      await tx.save();

      return serializeCheckout({
        checkoutUrl: kelviqRes.checkoutUrl,
        merchantTransactionId,
        provider: 'kelviq',
        checkoutType,
        amount: finalAmount,
        originalAmount,
        discountAmount,
        couponCode,
        creditsGranted,
        currency,
      });
    } catch (err) {
      tx.status = 'failed';
      await tx.save();
      throw err;
    }
  }

  // Legacy Stripe fallback (only if explicitly requested)
  try {
    const stripeRes = await createStripeCheckoutSession({
      tenantId: params.tenantId,
      merchantTransactionId,
      checkoutType,
      creditsGranted,
      planCode: targetPlan.code,
      planName: targetPlan.name,
      amountUsd: finalAmount,
      storedStripePriceId:
        checkoutType === 'credit_topup' || discountAmount > 0 ? undefined : storedStripePriceId,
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
      checkoutType,
      amount: finalAmount,
      originalAmount,
      discountAmount,
      couponCode,
      creditsGranted,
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
 * Atomically and idempotently credits a verified payment (subscription or credit top-up),
 * applies 30-day renewal credit rollover, records coupon redemptions, and records affiliate commission.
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
  kelviqCustomerId?: string;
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

  if (
    existing.currency !== params.paidCurrency ||
    Math.abs(existing.amount - params.paidAmount) > 0.05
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

  await ensureDefaultPlans();
  const plan = await Plan.findOne({ code: transitioned.planCode });
  if (!plan) {
    throw new AppError('Plan not found during payment crediting', 500, 'INTERNAL_ERROR');
  }

  if (transitioned.checkoutType === 'credit_topup') {
    await grantPoolCredits({
      tenantId: transitioned.tenantId,
      userId: transitioned.userId,
      pool: 'topup',
      type: 'topup_purchase',
      action: 'credit_topup_purchase',
      amount: transitioned.creditsGranted,
      idempotencyKey: `topup:${transitioned._id.toString()}`,
      referenceType: 'payment',
      referenceId: transitioned._id.toString(),
      description: `Purchased ${transitioned.creditsGranted} Add-on Credits (${plan.name} rate).`,
    });
  } else {
    const periodStart = params.periodStart || now;
    const periodEnd =
      params.periodEnd || new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    // Grant & rollover subscription credits BEFORE overwriting Subscription status to active
    await grantSubscriptionCreditsOnRenewal({
      tenantId: transitioned.tenantId,
      userId: transitioned.userId,
      plan,
      periodEnd,
      idempotencyKey: `sub-grant:${transitioned._id.toString()}`,
    });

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
          ...(params.kelviqCustomerId ? { kelviqCustomerId: params.kelviqCustomerId } : {}),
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
  }

  if (transitioned.couponId && transitioned.couponCode) {
    await recordCouponRedemptionIfNeeded({
      couponId: transitioned.couponId,
      code: transitioned.couponCode,
      tenantId: transitioned.tenantId,
      userId: transitioned.userId,
      paymentId: transitioned._id.toString(),
      originalAmount: transitioned.originalAmount || transitioned.amount,
      discountAmount: transitioned.discountAmount || 0,
      finalAmount: transitioned.amount,
      currency: transitioned.currency,
    });
  }

  await recordAffiliateCommissionForPayment(transitioned._id.toString()).catch(() => undefined);

  return {
    alreadyCredited: false,
    tenantId: transitioned.tenantId,
    planCode: plan.code,
  };
}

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
      { $set: { status: 'failed', rawVerifiedMeta: verification.raw } },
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

export async function verifyAndCreditKelviqTransaction(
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

  if (!tx.providerTransactionId) {
    return {
      verified: false,
      alreadyCredited: false,
      status: tx.status,
      merchantTransactionId,
    };
  }

  const session = await retrieveKelviqCheckoutSession(tx.providerTransactionId);
  if (!session.paid) {
    return {
      verified: false,
      alreadyCredited: false,
      status: session.status || 'pending',
      merchantTransactionId,
    };
  }

  const credited = await creditVerifiedPayment({
    merchantTransactionId,
    provider: 'kelviq',
    providerTransactionId: session.orderId || tx.providerTransactionId,
    paidAmount: session.amountUsd ?? tx.amount,
    paidCurrency: 'USD',
    rawMeta: session.raw,
    kelviqCustomerId: session.customerId || tx.tenantId,
  });

  return {
    verified: true,
    alreadyCredited: credited.alreadyCredited,
    status: 'succeeded',
    merchantTransactionId,
  };
}

export async function processKelviqWebhook(
  rawBody: Buffer,
  headers: Record<string, string | undefined>,
): Promise<{ received: true; eventType: string }> {
  const payload = verifyKelviqWebhookSignature({
    rawBody: rawBody.toString('utf8'),
    headers,
  });

  const eventType = String(payload.event || payload.type || 'unknown');
  const data = (payload.data as Record<string, unknown> | undefined) || payload;
  const metadata = (data.metadata as Record<string, unknown> | undefined) || {};
  const merchantTransactionId = String(
    metadata.merchantTransactionId || data.merchantTransactionId || '',
  ).trim();

  if (
    merchantTransactionId &&
    /paid|completed|succeeded|checkout\.session\.completed|order\.paid/i.test(eventType)
  ) {
    const tx = await PaymentTransaction.findOne({ merchantTransactionId });
    if (tx) {
      const rawAmt = data.totalAmount ?? data.amount ?? data.customAmount;
      const parsedAmt =
        typeof rawAmt === 'number'
          ? rawAmt
          : typeof rawAmt === 'string' && Number.isFinite(Number(rawAmt))
            ? Number(rawAmt)
            : tx.amount;

      await creditVerifiedPayment({
        merchantTransactionId,
        provider: 'kelviq',
        providerTransactionId: String(data.orderId || data.id || tx.providerTransactionId || merchantTransactionId),
        paidAmount: parsedAmt,
        paidCurrency: 'USD',
        rawMeta: payload,
        kelviqCustomerId: String(data.customerId || tx.tenantId),
      });
    }
  }

  return { received: true, eventType };
}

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
      billing_reason?: string | null;
    };
    const subId =
      typeof invoice.subscription === 'string'
        ? invoice.subscription
        : invoice.subscription?.id || '';
    const subMeta = invoice.subscription_details?.metadata || invoice.metadata || {};
    const merchantTransactionId = subMeta.merchantTransactionId || '';
    const amountPaid =
      typeof invoice.amount_paid === 'number' ? invoice.amount_paid / 100 : 0;

    let handledInitialCheckout = false;
    if (
      merchantTransactionId &&
      (!invoice.billing_reason || invoice.billing_reason === 'subscription_create')
    ) {
      const creditRes = await creditVerifiedPayment({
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
      handledInitialCheckout = !creditRes.alreadyCredited || invoice.billing_reason === 'subscription_create';
    }

    if (!handledInitialCheckout && subId) {
      const existingSub = await Subscription.findOne({ stripeSubscriptionId: subId });
      if (existingSub) {
        const plan = await Plan.findOne({ code: existingSub.planCode });
        const now = new Date();
        const nextEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
        if (plan) {
          await grantSubscriptionCreditsOnRenewal({
            tenantId: existingSub.tenantId,
            plan,
            periodEnd: nextEnd,
            idempotencyKey: `stripe-renew:${invoice.id || event.id}`,
          });
        }
        existingSub.status = 'active';
        existingSub.currentPeriodStart = now;
        existingSub.currentPeriodEnd = nextEnd;
        await existingSub.save();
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
