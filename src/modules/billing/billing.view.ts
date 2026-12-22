import {
  IPaymentTransaction,
  IPlan,
  ISubscription,
  IUsageLedger,
  PaymentCheckoutType,
  PaymentProvider,
} from './billing.model.js';
import { TopupPackOption } from './credit.service.js';

export function serializePlan(plan: IPlan) {
  return {
    code: plan.code,
    name: plan.name,
    description: plan.description,
    priceBdt: plan.priceBdt,
    priceUsd: plan.priceUsd,
    monthlyCredits: plan.monthlyCredits || 0,
    vaultLimitMb: plan.vaultLimitMb || 0,
    monthlyPostLimit: plan.monthlyPostLimit,
    monthlyReplyLimit: plan.monthlyReplyLimit,
    maxWorkspaces: plan.maxWorkspaces,
    maxChannels: plan.maxChannels,
    allowedPlatforms: plan.allowedPlatforms,
    isActive: plan.isActive,
  };
}

export function serializePlanList(plans: IPlan[]) {
  return {
    plans: plans.map(serializePlan),
  };
}

export function serializeSubscription(sub: ISubscription) {
  return {
    tenantId: sub.tenantId,
    planCode: sub.planCode,
    status: sub.status,
    provider: sub.provider,
    hasStripeCustomer: Boolean(sub.stripeCustomerId),
    hasKelviqCustomer: Boolean(sub.kelviqCustomerId),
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
    checkoutType: tx.checkoutType || 'subscription',
    merchantTransactionId: tx.merchantTransactionId,
    providerTransactionId: tx.providerTransactionId,
    planCode: tx.planCode,
    creditsGranted: tx.creditsGranted || 0,
    originalAmount: tx.originalAmount || tx.amount,
    discountAmount: tx.discountAmount || 0,
    couponCode: tx.couponCode || '',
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
  wallet: {
    subscriptionCredits: number;
    topupCredits: number;
    totalBalance: number;
    subscriptionExpiresAt: Date | null;
    totalCredited: number;
    totalSpent: number;
  };
  topupPacks: TopupPackOption[];
  providers: {
    eps: boolean;
    kelviq: boolean;
  };
}) {
  return {
    plan: serializePlan(params.plan),
    subscription: serializeSubscription(params.subscription),
    usage: serializeUsageLedger(params.ledger),
    wallet: params.wallet,
    topupPacks: params.topupPacks,
    providers: params.providers,
    transactions: params.transactions.map(serializePaymentTransaction),
  };
}

export function serializeCheckout(params: {
  checkoutUrl: string;
  merchantTransactionId: string;
  provider: PaymentProvider;
  checkoutType: PaymentCheckoutType;
  amount: number;
  originalAmount: number;
  discountAmount: number;
  couponCode: string;
  creditsGranted: number;
  currency: 'BDT' | 'USD';
}) {
  return params;
}
