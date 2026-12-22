import mongoose, { Document, Model, Schema } from 'mongoose';

export type PlanCode = 'free' | 'starter' | 'growth' | 'professional' | 'agency';
export type SubscriptionStatus =
  | 'free'
  | 'pending_payment'
  | 'active'
  | 'past_due'
  | 'expired'
  | 'cancelled';
export type BillingProvider = 'none' | 'eps' | 'kelviq' | 'stripe' | 'promo';
export type PaymentProvider = 'eps' | 'kelviq' | 'stripe';
export type PaymentTxStatus =
  | 'initiated'
  | 'validating'
  | 'succeeded'
  | 'failed'
  | 'refunded';
export type PaymentCheckoutType = 'subscription' | 'credit_topup';

export interface IPlan extends Document {
  code: PlanCode;
  name: string;
  description: string;
  priceBdt: number;
  priceUsd: number;
  stripePriceId: string;
  kelviqPlanId: string;
  monthlyCredits: number;
  vaultLimitMb: number;
  monthlyPostLimit: number;
  monthlyReplyLimit: number;
  maxWorkspaces: number;
  maxChannels: number;
  allowedPlatforms: string[];
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const planSchema = new Schema<IPlan>(
  {
    code: {
      type: String,
      required: true,
      unique: true,
      enum: ['free', 'starter', 'growth', 'professional', 'agency'],
    },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    priceBdt: { type: Number, required: true, min: 0 },
    priceUsd: { type: Number, required: true, min: 0 },
    stripePriceId: { type: String, default: '' },
    kelviqPlanId: { type: String, default: '' },
    monthlyCredits: { type: Number, required: true, default: 0, min: 0 },
    vaultLimitMb: { type: Number, required: true, default: 0, min: 0 },
    monthlyPostLimit: { type: Number, required: true, min: 0 },
    monthlyReplyLimit: { type: Number, required: true, min: 0 },
    maxWorkspaces: { type: Number, required: true, min: 1 },
    maxChannels: { type: Number, required: true, min: 1 },
    allowedPlatforms: { type: [String], default: ['facebook'] },
    isActive: { type: Boolean, default: true },
  },
  {
    timestamps: true,
    collection: 'plans',
  },
);

export const Plan: Model<IPlan> =
  (mongoose.models.Plan as Model<IPlan>) || mongoose.model<IPlan>('Plan', planSchema);

export interface ISubscription extends Document {
  tenantId: string;
  planCode: PlanCode;
  status: SubscriptionStatus;
  provider: BillingProvider;
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  kelviqCustomerId: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const subscriptionSchema = new Schema<ISubscription>(
  {
    tenantId: { type: String, required: true, unique: true },
    planCode: {
      type: String,
      required: true,
      enum: ['free', 'starter', 'growth', 'professional', 'agency'],
      default: 'free',
    },
    status: {
      type: String,
      required: true,
      enum: ['free', 'pending_payment', 'active', 'past_due', 'expired', 'cancelled'],
      default: 'free',
    },
    provider: {
      type: String,
      required: true,
      enum: ['none', 'eps', 'kelviq', 'stripe', 'promo'],
      default: 'none',
    },
    stripeCustomerId: { type: String, default: '', index: true },
    stripeSubscriptionId: { type: String, default: '', index: true },
    kelviqCustomerId: { type: String, default: '', index: true },
    currentPeriodStart: { type: Date, default: Date.now },
    currentPeriodEnd: { type: Date, default: Date.now },
    cancelAtPeriodEnd: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    collection: 'subscriptions',
  },
);

export const Subscription: Model<ISubscription> =
  (mongoose.models.Subscription as Model<ISubscription>) ||
  mongoose.model<ISubscription>('Subscription', subscriptionSchema);

export interface IUsageLedger extends Document {
  tenantId: string;
  periodKey: string;
  postLimit: number;
  postsUsed: number;
  replyLimit: number;
  repliesUsed: number;
  bonusPostCredits: number;
  bonusReplyCredits: number;
  createdAt: Date;
  updatedAt: Date;
}

const usageLedgerSchema = new Schema<IUsageLedger>(
  {
    tenantId: { type: String, required: true },
    periodKey: { type: String, required: true },
    postLimit: { type: Number, required: true, default: 10, min: 0 },
    postsUsed: { type: Number, required: true, default: 0, min: 0 },
    replyLimit: { type: Number, required: true, default: 30, min: 0 },
    repliesUsed: { type: Number, required: true, default: 0, min: 0 },
    bonusPostCredits: { type: Number, required: true, default: 0, min: 0 },
    bonusReplyCredits: { type: Number, required: true, default: 0, min: 0 },
  },
  {
    timestamps: true,
    collection: 'usage_ledgers',
  },
);

usageLedgerSchema.index({ tenantId: 1, periodKey: 1 }, { unique: true });

export const UsageLedger: Model<IUsageLedger> =
  (mongoose.models.UsageLedger as Model<IUsageLedger>) ||
  mongoose.model<IUsageLedger>('UsageLedger', usageLedgerSchema);

export interface IPaymentTransaction extends Document {
  tenantId: string;
  userId: string;
  provider: PaymentProvider;
  checkoutType: PaymentCheckoutType;
  merchantTransactionId: string;
  providerTransactionId: string;
  planCode: PlanCode;
  creditsGranted: number;
  originalAmount: number;
  discountAmount: number;
  couponId: string;
  couponCode: string;
  amount: number;
  currency: 'BDT' | 'USD';
  status: PaymentTxStatus;
  rawVerifiedMeta: Record<string, unknown>;
  creditedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const paymentTransactionSchema = new Schema<IPaymentTransaction>(
  {
    tenantId: { type: String, required: true, index: true },
    userId: { type: String, default: '', index: true },
    provider: {
      type: String,
      required: true,
      enum: ['eps', 'kelviq', 'stripe'],
    },
    checkoutType: {
      type: String,
      required: true,
      enum: ['subscription', 'credit_topup'],
      default: 'subscription',
    },
    merchantTransactionId: { type: String, required: true, unique: true },
    providerTransactionId: { type: String, default: '' },
    planCode: {
      type: String,
      required: true,
      enum: ['free', 'starter', 'growth', 'professional', 'agency'],
    },
    creditsGranted: { type: Number, default: 0, min: 0 },
    originalAmount: { type: Number, default: 0, min: 0 },
    discountAmount: { type: Number, default: 0, min: 0 },
    couponId: { type: String, default: '' },
    couponCode: { type: String, default: '' },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, enum: ['BDT', 'USD'] },
    status: {
      type: String,
      required: true,
      enum: ['initiated', 'validating', 'succeeded', 'failed', 'refunded'],
      default: 'initiated',
      index: true,
    },
    rawVerifiedMeta: { type: Schema.Types.Mixed, default: {} },
    creditedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'payment_transactions',
  },
);

paymentTransactionSchema.index(
  { provider: 1, providerTransactionId: 1 },
  {
    unique: true,
    partialFilterExpression: { providerTransactionId: { $gt: '' } },
  },
);

export const PaymentTransaction: Model<IPaymentTransaction> =
  (mongoose.models.PaymentTransaction as Model<IPaymentTransaction>) ||
  mongoose.model<IPaymentTransaction>(
    'PaymentTransaction',
    paymentTransactionSchema,
  );

export interface ICreditWallet extends Document {
  tenantId: string;
  subscriptionCredits: number;
  topupCredits: number;
  subscriptionExpiresAt: Date | null;
  totalCredited: number;
  totalSpent: number;
  createdAt: Date;
  updatedAt: Date;
}

const creditWalletSchema = new Schema<ICreditWallet>(
  {
    tenantId: { type: String, required: true, unique: true },
    subscriptionCredits: { type: Number, required: true, default: 0, min: 0 },
    topupCredits: { type: Number, required: true, default: 0, min: 0 },
    subscriptionExpiresAt: { type: Date, default: null },
    totalCredited: { type: Number, required: true, default: 0, min: 0 },
    totalSpent: { type: Number, required: true, default: 0, min: 0 },
  },
  {
    timestamps: true,
    collection: 'credit_wallets',
  },
);

export const CreditWallet: Model<ICreditWallet> =
  (mongoose.models.CreditWallet as Model<ICreditWallet>) ||
  mongoose.model<ICreditWallet>('CreditWallet', creditWalletSchema);

export type CreditTransactionDirection = 'credit' | 'debit' | 'expire';
export type CreditTransactionType =
  | 'subscription_grant'
  | 'subscription_rollover'
  | 'subscription_expire'
  | 'topup_purchase'
  | 'telegram_bonus'
  | 'ai_generation'
  | 'refund'
  | 'admin_adjust';

export interface ICreditTransaction extends Document {
  tenantId: string;
  userId: string;
  direction: CreditTransactionDirection;
  type: CreditTransactionType;
  action: string;
  amount: number;
  subscriptionDelta: number;
  topupDelta: number;
  balanceBefore: number;
  balanceAfter: number;
  subscriptionBalanceAfter: number;
  topupBalanceAfter: number;
  idempotencyKey: string;
  referenceType: string;
  referenceId: string;
  description: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const creditTransactionSchema = new Schema<ICreditTransaction>(
  {
    tenantId: { type: String, required: true, index: true },
    userId: { type: String, default: '' },
    direction: { type: String, required: true, enum: ['credit', 'debit', 'expire'] },
    type: {
      type: String,
      required: true,
      enum: [
        'subscription_grant',
        'subscription_rollover',
        'subscription_expire',
        'topup_purchase',
        'telegram_bonus',
        'ai_generation',
        'refund',
        'admin_adjust',
      ],
    },
    action: { type: String, default: '' },
    amount: { type: Number, required: true, min: 0 },
    subscriptionDelta: { type: Number, default: 0 },
    topupDelta: { type: Number, default: 0 },
    balanceBefore: { type: Number, required: true, min: 0 },
    balanceAfter: { type: Number, required: true, min: 0 },
    subscriptionBalanceAfter: { type: Number, required: true, min: 0 },
    topupBalanceAfter: { type: Number, required: true, min: 0 },
    idempotencyKey: { type: String, required: true, unique: true },
    referenceType: { type: String, default: '' },
    referenceId: { type: String, default: '' },
    description: { type: String, default: '' },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
    collection: 'credit_transactions',
  },
);

creditTransactionSchema.index({ tenantId: 1, createdAt: -1 });

export const CreditTransaction: Model<ICreditTransaction> =
  (mongoose.models.CreditTransaction as Model<ICreditTransaction>) ||
  mongoose.model<ICreditTransaction>('CreditTransaction', creditTransactionSchema);
