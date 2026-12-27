import { AppError } from '../../core/errors.js';
import {
  CreditTransaction,
  CreditTransactionType,
  CreditWallet,
  ICreditTransaction,
  ICreditWallet,
  IPlan,
  Plan,
  PlanCode,
  Subscription,
} from './billing.model.js';
import { isSuperAdminTenant } from './quota.service.js';

export const CREDIT_EXPIRY_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
export const USD_TO_BDT_RATE = Number(process.env.USD_TO_BDT_RATE) || 125;

export interface TopupPackOption {
  packId: string;
  name: string;
  credits: number;
  priceUsd: number;
  priceBdt: number;
  perCreditUsd: number;
  planCode: PlanCode;
}

export const TOPUP_CREDIT_QUANTITIES = [25, 50, 150, 400] as const;

export function buildTopupPacksForPlan(plan: IPlan): TopupPackOption[] {
  const effectiveCredits = plan.monthlyCredits > 0 ? plan.monthlyCredits : 50;
  const basePriceUsd = plan.priceUsd > 0 ? plan.priceUsd : 17.99;
  const perCreditUsd = basePriceUsd / effectiveCredits;

  return TOPUP_CREDIT_QUANTITIES.map((qty) => {
    const priceUsd = Math.round(qty * perCreditUsd * 100) / 100;
    const priceBdt = Math.round(priceUsd * USD_TO_BDT_RATE);
    return {
      packId: `topup_${qty}`,
      name: `${qty} Add-on Credits`,
      credits: qty,
      priceUsd,
      priceBdt,
      perCreditUsd: Math.round(perCreditUsd * 10000) / 10000,
      planCode: plan.code,
    };
  });
}

async function ensureWalletDoc(tenantId: string): Promise<ICreditWallet> {
  return CreditWallet.findOneAndUpdate(
    { tenantId },
    {
      $setOnInsert: {
        tenantId,
        subscriptionCredits: 0,
        topupCredits: 0,
        subscriptionExpiresAt: null,
        totalCredited: 0,
        totalSpent: 0,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );
}

/**
 * Loads the tenant's wallet and expires unused `subscriptionCredits` if the 30-day
 * subscription window (+ grace period) elapsed without renewal.
 * `topupCredits` never expire on subscription expiry.
 */
export async function getTenantCreditWallet(tenantId: string): Promise<{
  wallet: ICreditWallet;
  totalBalance: number;
}> {
  let wallet = await ensureWalletDoc(tenantId);
  const sub = await Subscription.findOne({ tenantId }).lean();

  if (
    wallet.subscriptionCredits > 0 &&
    wallet.subscriptionExpiresAt &&
    Date.now() > wallet.subscriptionExpiresAt.getTime() + CREDIT_EXPIRY_GRACE_MS &&
    (!sub || sub.status !== 'active' || (sub.currentPeriodEnd && Date.now() > sub.currentPeriodEnd.getTime() + CREDIT_EXPIRY_GRACE_MS))
  ) {
    const expiredAmount = wallet.subscriptionCredits;
    const expiresKey = `sub-expire:${tenantId}:${wallet.subscriptionExpiresAt.toISOString()}`;
    const updated = await CreditWallet.findOneAndUpdate(
      { tenantId, subscriptionCredits: { $gt: 0 } },
      { $set: { subscriptionCredits: 0 } },
      { returnDocument: 'after' },
    );
    if (updated) {
      wallet = updated;
      const before = expiredAmount + (wallet.topupCredits || 0);
      const after = wallet.topupCredits || 0;
      await CreditTransaction.create({
        tenantId,
        userId: '',
        direction: 'expire',
        type: 'subscription_expire',
        action: 'subscription_expired',
        amount: expiredAmount,
        subscriptionDelta: -expiredAmount,
        topupDelta: 0,
        balanceBefore: before,
        balanceAfter: after,
        subscriptionBalanceAfter: 0,
        topupBalanceAfter: wallet.topupCredits || 0,
        idempotencyKey: expiresKey,
        referenceType: 'subscription',
        referenceId: tenantId,
        description: `Expired ${expiredAmount} unused monthly subscription credits after 30-day cycle ended without renewal.`,
      }).catch(() => undefined);
    }
  }

  const totalBalance = (wallet.subscriptionCredits || 0) + (wallet.topupCredits || 0);
  return { wallet, totalBalance };
}

export async function grantPoolCredits(params: {
  tenantId: string;
  userId?: string;
  pool: 'subscription' | 'topup';
  type: CreditTransactionType;
  action: string;
  amount: number;
  idempotencyKey: string;
  description: string;
  referenceType?: string;
  referenceId?: string;
  newSubscriptionExpiresAt?: Date | null;
  resetSubscriptionPoolBeforeGrant?: boolean;
  metadata?: Record<string, unknown>;
}): Promise<{ wallet: ICreditWallet; transaction: ICreditTransaction; alreadyApplied: boolean }> {
  const cleanAmount = Math.max(0, Math.round(params.amount));
  const existingTx = await CreditTransaction.findOne({ idempotencyKey: params.idempotencyKey });
  if (existingTx) {
    const { wallet } = await getTenantCreditWallet(params.tenantId);
    return { wallet, transaction: existingTx, alreadyApplied: true };
  }

  // Atomically claim the idempotency slot before mutating wallet balances so concurrent callers cannot double-credit.
  let tx: ICreditTransaction;
  try {
    tx = await CreditTransaction.create({
      tenantId: params.tenantId,
      userId: params.userId || '',
      direction: 'credit',
      type: params.type,
      action: params.action,
      amount: cleanAmount,
      subscriptionDelta: params.pool === 'subscription' ? cleanAmount : 0,
      topupDelta: params.pool === 'topup' ? cleanAmount : 0,
      balanceBefore: 0,
      balanceAfter: 0,
      subscriptionBalanceAfter: 0,
      topupBalanceAfter: 0,
      idempotencyKey: params.idempotencyKey,
      referenceType: params.referenceType || '',
      referenceId: params.referenceId || '',
      description: params.description,
      metadata: params.metadata || {},
    });
  } catch {
    const dup = await CreditTransaction.findOne({ idempotencyKey: params.idempotencyKey });
    if (dup) {
      const { wallet } = await getTenantCreditWallet(params.tenantId);
      return { wallet, transaction: dup, alreadyApplied: true };
    }
    throw new AppError('Could not reserve credit grant transaction', 500, 'INTERNAL_ERROR');
  }

  try {
    let updatedWallet: ICreditWallet | null = null;
    let beforeTotal = 0;
    let subDelta = 0;
    let topupDelta = 0;

    if (params.pool === 'subscription' && params.resetSubscriptionPoolBeforeGrant) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = await ensureWalletDoc(params.tenantId);
        const beforeSub = current.subscriptionCredits || 0;
        const beforeTopup = current.topupCredits || 0;
        beforeTotal = beforeSub + beforeTopup;
        subDelta = cleanAmount - beforeSub;

        updatedWallet = await CreditWallet.findOneAndUpdate(
          { tenantId: params.tenantId, subscriptionCredits: beforeSub },
          {
            $set: {
              subscriptionCredits: cleanAmount,
              ...(params.newSubscriptionExpiresAt !== undefined
                ? { subscriptionExpiresAt: params.newSubscriptionExpiresAt }
                : {}),
            },
            $inc: { totalCredited: cleanAmount },
          },
          { returnDocument: 'after' },
        );
        if (updatedWallet) break;
      }
      if (!updatedWallet) {
        throw new AppError('Concurrent wallet update while resetting subscription pool', 409, 'CONFLICT');
      }
    } else {
      await ensureWalletDoc(params.tenantId);
      const incObj: Record<string, number> = { totalCredited: cleanAmount };
      if (params.pool === 'subscription') {
        incObj.subscriptionCredits = cleanAmount;
        subDelta = cleanAmount;
      } else {
        incObj.topupCredits = cleanAmount;
        topupDelta = cleanAmount;
      }
      updatedWallet = await CreditWallet.findOneAndUpdate(
        { tenantId: params.tenantId },
        {
          $inc: incObj,
          ...(params.newSubscriptionExpiresAt !== undefined
            ? { $set: { subscriptionExpiresAt: params.newSubscriptionExpiresAt } }
            : {}),
        },
        { upsert: true, returnDocument: 'after' },
      );
      const afterTotal = (updatedWallet!.subscriptionCredits || 0) + (updatedWallet!.topupCredits || 0);
      beforeTotal = Math.max(0, afterTotal - cleanAmount);
    }

    if (!updatedWallet) {
      throw new AppError('Wallet could not be updated', 500, 'INTERNAL_ERROR');
    }
    const nextTotal = (updatedWallet.subscriptionCredits || 0) + (updatedWallet.topupCredits || 0);
    await CreditTransaction.updateOne(
      { _id: tx._id },
      {
        $set: {
          subscriptionDelta: subDelta,
          topupDelta,
          balanceBefore: beforeTotal,
          balanceAfter: nextTotal,
          subscriptionBalanceAfter: updatedWallet.subscriptionCredits,
          topupBalanceAfter: updatedWallet.topupCredits,
        },
      },
    );

    const savedTx = (await CreditTransaction.findById(tx._id)) || tx;
    return { wallet: updatedWallet, transaction: savedTx, alreadyApplied: false };
  } catch (err) {
    await CreditTransaction.deleteOne({ _id: tx._id }).catch(() => undefined);
    throw err;
  }
}

/**
 * Handles 30-day renewal rollover:
 * - If renewed while active / within grace before expiry, existing `subscriptionCredits` roll over and stack!
 * - If expired before renewing, `subscriptionCredits` reset cleanly to the new plan's monthly credits.
 */
export async function grantSubscriptionCreditsOnRenewal(params: {
  tenantId: string;
  userId?: string;
  plan: IPlan;
  periodEnd: Date;
  idempotencyKey: string;
}): Promise<{ rolledOverCredits: number; totalSubscriptionCredits: number }> {
  const { wallet } = await getTenantCreditWallet(params.tenantId);
  const sub = await Subscription.findOne({ tenantId: params.tenantId }).lean();
  const nowMs = Date.now();
  const stillEligibleToRollover =
    Boolean(wallet.subscriptionExpiresAt) &&
    nowMs <= wallet.subscriptionExpiresAt!.getTime() + CREDIT_EXPIRY_GRACE_MS &&
    sub?.status !== 'expired';

  const rolledOverCredits = stillEligibleToRollover ? wallet.subscriptionCredits || 0 : 0;

  const res = await grantPoolCredits({
    tenantId: params.tenantId,
    userId: params.userId,
    pool: 'subscription',
    type: rolledOverCredits > 0 ? 'subscription_rollover' : 'subscription_grant',
    action: 'subscription_credit_grant',
    amount: params.plan.monthlyCredits,
    idempotencyKey: params.idempotencyKey,
    newSubscriptionExpiresAt: params.periodEnd,
    resetSubscriptionPoolBeforeGrant: !stillEligibleToRollover,
    referenceType: 'subscription',
    referenceId: params.plan.code,
    description:
      rolledOverCredits > 0
        ? `Renewed ${params.plan.name}: +${params.plan.monthlyCredits} credits (rolled over ${rolledOverCredits} unused credits).`
        : `Activated ${params.plan.name}: +${params.plan.monthlyCredits} monthly credits.`,
  });

  return {
    rolledOverCredits,
    totalSubscriptionCredits: res.wallet.subscriptionCredits,
  };
}

/**
 * Atomically debits credits (consumes `subscriptionCredits` first, then `topupCredits`).
 * Throws HTTP 402 `CREDIT_EXHAUSTED` if insufficient.
 */
export async function debitTenantCredits(params: {
  tenantId: string;
  userId?: string;
  amount: number;
  action: string;
  idempotencyKey: string;
  referenceType?: string;
  referenceId?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}): Promise<{
  wallet: ICreditWallet;
  transaction: ICreditTransaction | null;
  subscriptionDeducted: number;
  topupDeducted: number;
}> {
  const cleanAmount = Math.max(0, Math.round(params.amount));
  if (cleanAmount === 0) {
    const { wallet } = await getTenantCreditWallet(params.tenantId);
    return { wallet, transaction: null, subscriptionDeducted: 0, topupDeducted: 0 };
  }

  const existingTx = await CreditTransaction.findOne({ idempotencyKey: params.idempotencyKey });
  if (existingTx) {
    const { wallet } = await getTenantCreditWallet(params.tenantId);
    return {
      wallet,
      transaction: existingTx,
      subscriptionDeducted: Math.abs(existingTx.subscriptionDelta || 0),
      topupDeducted: Math.abs(existingTx.topupDelta || 0),
    };
  }

  if (await isSuperAdminTenant(params.tenantId)) {
    const { wallet } = await getTenantCreditWallet(params.tenantId);
    return { wallet, transaction: null, subscriptionDeducted: 0, topupDeducted: 0 };
  }

  // Ensure expiry is processed before checking balance
  await getTenantCreditWallet(params.tenantId);

  // Retry loop for atomic conditional compare-and-set across both pools
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await ensureWalletDoc(params.tenantId);
    const subAvail = current.subscriptionCredits || 0;
    const topupAvail = current.topupCredits || 0;
    const totalAvail = subAvail + topupAvail;

    if (totalAvail < cleanAmount) {
      throw new AppError(
        `Insufficient credits. Required: ${cleanAmount}, Available: ${totalAvail}. Purchase add-on credits or upgrade your plan.`,
        402,
        'CREDIT_EXHAUSTED',
        {
          requiredCredits: cleanAmount,
          availableCredits: totalAvail,
          missingCredits: cleanAmount - totalAvail,
          resource: 'credits',
        },
      );
    }

    const subDeduct = Math.min(subAvail, cleanAmount);
    const topupDeduct = cleanAmount - subDeduct;

    const updated = await CreditWallet.findOneAndUpdate(
      {
        tenantId: params.tenantId,
        subscriptionCredits: subAvail,
        topupCredits: topupAvail,
      },
      {
        $inc: {
          subscriptionCredits: -subDeduct,
          topupCredits: -topupDeduct,
          totalSpent: cleanAmount,
        },
      },
      { returnDocument: 'after' },
    );

    if (updated) {
      const tx = await CreditTransaction.create({
        tenantId: params.tenantId,
        userId: params.userId || '',
        direction: 'debit',
        type: 'ai_generation',
        action: params.action,
        amount: cleanAmount,
        subscriptionDelta: -subDeduct,
        topupDelta: -topupDeduct,
        balanceBefore: totalAvail,
        balanceAfter: totalAvail - cleanAmount,
        subscriptionBalanceAfter: updated.subscriptionCredits,
        topupBalanceAfter: updated.topupCredits,
        idempotencyKey: params.idempotencyKey,
        referenceType: params.referenceType || '',
        referenceId: params.referenceId || '',
        description: params.description || `Used ${cleanAmount} credit(s) for ${params.action}`,
        metadata: params.metadata || {},
      });
      return {
        wallet: updated,
        transaction: tx,
        subscriptionDeducted: subDeduct,
        topupDeducted: topupDeduct,
      };
    }
  }

  throw new AppError('Could not reserve credits due to concurrent update; please retry.', 409, 'CONFLICT');
}

export async function refundTenantCredits(params: {
  tenantId: string;
  userId?: string;
  originalIdempotencyKey: string;
  refundIdempotencyKey?: string;
  reason?: string;
}): Promise<boolean> {
  const refundKey = params.refundIdempotencyKey || `refund:${params.originalIdempotencyKey}`;
  const alreadyRefunded = await CreditTransaction.findOne({ idempotencyKey: refundKey });
  if (alreadyRefunded) return true;

  const original = await CreditTransaction.findOne({
    idempotencyKey: params.originalIdempotencyKey,
    direction: 'debit',
  });
  if (!original || original.amount <= 0) return false;

  const subRestore = Math.max(0, Math.abs(original.subscriptionDelta || 0));
  const topupRestore = Math.max(0, Math.abs(original.topupDelta || 0));
  const totalRestore = subRestore + topupRestore || original.amount;

  let refundTx: ICreditTransaction;
  try {
    refundTx = await CreditTransaction.create({
      tenantId: params.tenantId,
      userId: params.userId || original.userId || '',
      direction: 'credit',
      type: 'refund',
      action: original.action,
      amount: totalRestore,
      subscriptionDelta: subRestore,
      topupDelta: topupRestore,
      balanceBefore: 0,
      balanceAfter: 0,
      subscriptionBalanceAfter: 0,
      topupBalanceAfter: 0,
      idempotencyKey: refundKey,
      referenceType: original.referenceType,
      referenceId: original.referenceId,
      description: params.reason || `Auto-refunded ${totalRestore} credit(s) after generation failure.`,
    });
  } catch {
    return true;
  }

  try {
    await ensureWalletDoc(params.tenantId);
    const updated = await CreditWallet.findOneAndUpdate(
      { tenantId: params.tenantId },
      {
        $inc: {
          subscriptionCredits: subRestore,
          topupCredits: topupRestore,
          totalSpent: -totalRestore,
        },
      },
      { upsert: true, returnDocument: 'after' },
    );

    const afterTotal = (updated.subscriptionCredits || 0) + (updated.topupCredits || 0);
    await CreditTransaction.updateOne(
      { _id: refundTx._id },
      {
        $set: {
          balanceBefore: Math.max(0, afterTotal - totalRestore),
          balanceAfter: afterTotal,
          subscriptionBalanceAfter: updated.subscriptionCredits,
          topupBalanceAfter: updated.topupCredits,
        },
      },
    );
    return true;
  } catch (err) {
    await CreditTransaction.deleteOne({ _id: refundTx._id }).catch(() => undefined);
    throw err;
  }
}

export async function getCreditLedgerOverview(
  tenantId: string,
  page = 1,
  limit = 20,
) {
  const safePage = Math.max(1, Math.round(page));
  const safeLimit = Math.min(100, Math.max(1, Math.round(limit)));
  const [{ wallet, totalBalance }, sub, totalCount, items] = await Promise.all([
    getTenantCreditWallet(tenantId),
    Subscription.findOne({ tenantId }).lean(),
    CreditTransaction.countDocuments({ tenantId }),
    CreditTransaction.find({ tenantId })
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .lean(),
  ]);

  const planCode: PlanCode =
    sub && (sub.status === 'active' || sub.status === 'past_due') ? sub.planCode : 'free';
  const activePlan =
    (await Plan.findOne({ code: planCode }).lean()) ||
    (await Plan.findOne({ code: 'free' }).lean());

  return {
    wallet: {
      subscriptionCredits: wallet.subscriptionCredits || 0,
      topupCredits: wallet.topupCredits || 0,
      totalBalance,
      subscriptionExpiresAt: wallet.subscriptionExpiresAt,
      totalCredited: wallet.totalCredited || 0,
      totalSpent: wallet.totalSpent || 0,
    },
    topupPacks: activePlan ? buildTopupPacksForPlan(activePlan as unknown as IPlan) : [],
    transactions: items.map((t) => ({
      id: t._id.toString(),
      direction: t.direction,
      type: t.type,
      action: t.action,
      amount: t.amount,
      balanceBefore: t.balanceBefore,
      balanceAfter: t.balanceAfter,
      description: t.description,
      createdAt: t.createdAt,
    })),
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / safeLimit)),
    },
  };
}
