import mongoose, { Document, Model, Schema } from 'mongoose';

export type PlanCode = 'free' | 'starter' | 'growth' | 'agency';
export type SubscriptionStatus =
  | 'free'
  | 'pending_payment'
  | 'active'
  | 'past_due'
  | 'expired'
  | 'cancelled';
export type BillingProvider = 'none' | 'eps' | 'stripe' | 'promo';
export type PaymentProvider = 'eps' | 'stripe';
export type PurchaseType = 'subscription' | 'topup';
export type PaymentTxStatus =
  | 'initiated'
  | 'validating'
  | 'succeeded'
  | 'failed'
  | 'refunded';

export interface IPlan extends Document {
  code: PlanCode;
  name: string;
  description: string;
  priceBdt: number;
  priceUsd: number;
  stripePriceId: string;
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
      enum: ['free', 'starter', 'growth', 'agency'],
    },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    priceBdt: { type: Number, required: true, min: 0 },
    priceUsd: { type: Number, required: true, min: 0 },
    stripePriceId: { type: String, default: '' },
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
      enum: ['free', 'starter', 'growth', 'agency'],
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
      enum: ['none', 'eps', 'stripe', 'promo'],
      default: 'none',
    },
    stripeCustomerId: { type: String, default: '', index: true },
    stripeSubscriptionId: { type: String, default: '', index: true },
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
  provider: PaymentProvider;
  purchaseType: PurchaseType;
  merchantTransactionId: string;
  providerTransactionId: string;
  planCode: PlanCode;
  topupPackCode: string;
  topupPostCredits: number;
  topupReplyCredits: number;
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
    provider: {
      type: String,
      required: true,
      enum: ['eps', 'stripe'],
    },
    purchaseType: {
      type: String,
      required: true,
      enum: ['subscription', 'topup'],
      default: 'subscription',
    },
    merchantTransactionId: { type: String, required: true, unique: true },
    providerTransactionId: { type: String, default: '' },
    planCode: {
      type: String,
      required: true,
      enum: ['free', 'starter', 'growth', 'agency'],
      default: 'free',
    },
    topupPackCode: { type: String, default: '' },
    topupPostCredits: { type: Number, default: 0, min: 0 },
    topupReplyCredits: { type: Number, default: 0, min: 0 },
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
