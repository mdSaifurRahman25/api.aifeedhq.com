import {
  IPaymentTransaction,
  IPlan,
  ISubscription,
  IUsageLedger,
  PaymentProvider,
} from './billing.model.js';
import { TopupPackSeed } from './quota.service.js';

export function serializePlan(plan: IPlan) {
  return {
    code: plan.code,
    name: plan.name,
    description: plan.description,
    priceBdt: plan.priceBdt,
    priceUsd: plan.priceUsd,
    monthlyPostLimit: plan.monthlyPostLimit,
    monthlyReplyLimit: plan.monthlyReplyLimit,
    maxWorkspaces: plan.maxWorkspaces,
    maxChannels: plan.maxChannels,
    allowedPlatforms: plan.allowedPlatforms,
    isActive: plan.isActive,
  };
}

export function serializePlanList(plans: IPlan[], topupPacks: TopupPackSeed[] = []) {
  return {
    plans: plans.map(serializePlan),
    topupPacks: topupPacks.map((pack) => ({
      code: pack.code,
      name: pack.name,
      description: pack.description,
      postCredits: pack.postCredits,
      replyCredits: pack.replyCredits,
      priceBdt: pack.priceBdt,
      priceUsd: pack.priceUsd,
    })),
  };
}

export function serializeSubscription(sub: ISubscription) {
  return {
    tenantId: sub.tenantId,
    planCode: sub.planCode,
    status: sub.status,
    provider: sub.provider,
    hasStripeCustomer: Boolean(sub.stripeCustomerId),
    currentPeriodStart: sub.currentPeriodStart,
    currentPeriodEnd: sub.currentPeriodEnd,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
  };
}

export function serializeUsageLedger(ledger: IUsageLedger) {
  return {
    tenantId: ledger.tenantId,
    periodKey: ledger.periodKey,
    postLimit: ledger.postLimit,
    postsUsed: ledger.postsUsed,
    postsRemaining: Math.max(0, ledger.postLimit - ledger.postsUsed),
    bonusPostCredits: ledger.bonusPostCredits || 0,
    replyLimit: ledger.replyLimit,
    repliesUsed: ledger.repliesUsed,
    repliesRemaining: Math.max(0, ledger.replyLimit - ledger.repliesUsed),
    bonusReplyCredits: ledger.bonusReplyCredits || 0,
    updatedAt: ledger.updatedAt,
  };
}

export function serializePaymentTransaction(tx: IPaymentTransaction) {
  return {
    id: tx._id.toString(),
    tenantId: tx.tenantId,
    provider: tx.provider,
    purchaseType: tx.purchaseType || 'subscription',
    merchantTransactionId: tx.merchantTransactionId,
    providerTransactionId: tx.providerTransactionId,
    planCode: tx.planCode,
    topupPackCode: tx.topupPackCode || '',
    topupPostCredits: tx.topupPostCredits || 0,
    topupReplyCredits: tx.topupReplyCredits || 0,
    amount: tx.amount,
    currency: tx.currency,
    status: tx.status,
    creditedAt: tx.creditedAt,
    createdAt: tx.createdAt,
  };
}

export function serializeBillingSummaryResponse(params: {
  plan: IPlan;
  subscription: ISubscription;
  ledger: IUsageLedger;
  transactions: IPaymentTransaction[];
}) {
  return {
    plan: serializePlan(params.plan),
    subscription: serializeSubscription(params.subscription),
    usage: serializeUsageLedger(params.ledger),
    transactions: params.transactions.map(serializePaymentTransaction),
  };
}

export function serializeCheckout(params: {
  checkoutUrl: string;
  merchantTransactionId: string;
  provider: PaymentProvider;
  amount: number;
  currency: 'BDT' | 'USD';
}) {
  return params;
}
