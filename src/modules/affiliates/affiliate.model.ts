import mongoose, { Document, Model, Schema } from 'mongoose';

export type AffiliateStatus = 'active' | 'suspended';
export type ReferralStatus = 'captured' | 'converted';
export type CommissionStatus = 'pending' | 'approved' | 'paid' | 'rejected';
export type CommissionAttributionSource = 'coupon' | 'referral';
export type WithdrawalStatus = 'requested' | 'paid' | 'rejected';
export type WithdrawalMethod = 'bkash' | 'bank';

export interface ICoupon extends Document {
  code: string;
  discountPercent: number;
  active: boolean;
  expiresAt: Date;
  maxRedemptions: number | null;
  usedCount: number;
  description: string;
  createdByUserId: string;
  affiliateId: string;
  createdAt: Date;
  updatedAt: Date;
}

const couponSchema = new Schema<ICoupon>(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true, maxlength: 40 },
    discountPercent: { type: Number, required: true, min: 1, max: 99 },
    active: { type: Boolean, default: true, index: true },
    expiresAt: { type: Date, required: true },
    maxRedemptions: { type: Number, default: null },
    usedCount: { type: Number, default: 0, min: 0 },
    description: { type: String, default: '', trim: true, maxlength: 240 },
    createdByUserId: { type: String, default: '' },
    affiliateId: { type: String, default: '', index: true },
  },
  { timestamps: true, collection: 'coupons' },
);

export const Coupon: Model<ICoupon> =
  (mongoose.models.Coupon as Model<ICoupon>) || mongoose.model<ICoupon>('Coupon', couponSchema);

export interface ICouponRedemption extends Document {
  couponId: string;
  code: string;
  tenantId: string;
  userId: string;
  paymentId: string;
  discountPercent: number;
  originalAmount: number;
  discountAmount: number;
  finalAmount: number;
  currency: 'BDT' | 'USD';
  createdAt: Date;
  updatedAt: Date;
}

const couponRedemptionSchema = new Schema<ICouponRedemption>(
  {
    couponId: { type: String, required: true, index: true },
    code: { type: String, required: true },
    tenantId: { type: String, required: true, index: true },
    userId: { type: String, default: '' },
    paymentId: { type: String, required: true, unique: true },
    discountPercent: { type: Number, required: true },
    originalAmount: { type: Number, required: true },
    discountAmount: { type: Number, required: true },
    finalAmount: { type: Number, required: true },
    currency: { type: String, required: true, enum: ['BDT', 'USD'] },
  },
  { timestamps: true, collection: 'coupon_redemptions' },
);

export const CouponRedemption: Model<ICouponRedemption> =
  (mongoose.models.CouponRedemption as Model<ICouponRedemption>) ||
  mongoose.model<ICouponRedemption>('CouponRedemption', couponRedemptionSchema);

export interface IAffiliate extends Document {
  userId: string;
  tenantId: string;
  referralCode: string;
  status: AffiliateStatus;
  commissionPercent: number;
  createdAt: Date;
  updatedAt: Date;
}

const affiliateSchema = new Schema<IAffiliate>(
  {
    userId: { type: String, required: true, unique: true },
    tenantId: { type: String, default: '', index: true },
    referralCode: { type: String, required: true, unique: true, uppercase: true, trim: true, maxlength: 20 },
    status: { type: String, required: true, enum: ['active', 'suspended'], default: 'active' },
    commissionPercent: { type: Number, required: true, min: 1, max: 99, default: 10 },
  },
  { timestamps: true, collection: 'affiliates' },
);

export const Affiliate: Model<IAffiliate> =
  (mongoose.models.Affiliate as Model<IAffiliate>) ||
  mongoose.model<IAffiliate>('Affiliate', affiliateSchema);

export interface IReferral extends Document {
  affiliateId: string;
  affiliateUserId: string;
  referredUserId: string;
  referredTenantId: string;
  referralCode: string;
  status: ReferralStatus;
  convertedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const referralSchema = new Schema<IReferral>(
  {
    affiliateId: { type: String, required: true, index: true },
    affiliateUserId: { type: String, required: true },
    referredUserId: { type: String, required: true, unique: true },
    referredTenantId: { type: String, default: '', index: true },
    referralCode: { type: String, required: true },
    status: { type: String, required: true, enum: ['captured', 'converted'], default: 'captured' },
    convertedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'referrals' },
);

export const Referral: Model<IReferral> =
  (mongoose.models.Referral as Model<IReferral>) ||
  mongoose.model<IReferral>('Referral', referralSchema);

export interface ICommission extends Document {
  affiliateId: string;
  affiliateUserId: string;
  referredUserId: string;
  referredTenantId: string;
  paymentId: string;
  referralId: string;
  couponId: string;
  withdrawalId: string;
  attributionSource: CommissionAttributionSource;
  commissionPercent: number;
  baseAmountUsd: number;
  commissionAmountBdt: number;
  status: CommissionStatus;
  adminNote: string;
  createdAt: Date;
  updatedAt: Date;
}

const commissionSchema = new Schema<ICommission>(
  {
    affiliateId: { type: String, required: true, index: true },
    affiliateUserId: { type: String, required: true, index: true },
    referredUserId: { type: String, required: true, unique: true },
    referredTenantId: { type: String, default: '' },
    paymentId: { type: String, required: true, unique: true },
    referralId: { type: String, default: '' },
    couponId: { type: String, default: '' },
    withdrawalId: { type: String, default: '', index: true },
    attributionSource: { type: String, required: true, enum: ['coupon', 'referral'] },
    commissionPercent: { type: Number, required: true, min: 1, max: 99 },
    baseAmountUsd: { type: Number, required: true, min: 0 },
    commissionAmountBdt: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      required: true,
      enum: ['pending', 'approved', 'paid', 'rejected'],
      default: 'pending',
      index: true,
    },
    adminNote: { type: String, default: '' },
  },
  { timestamps: true, collection: 'commissions' },
);

export const Commission: Model<ICommission> =
  (mongoose.models.Commission as Model<ICommission>) ||
  mongoose.model<ICommission>('Commission', commissionSchema);

export interface IWithdrawal extends Document {
  affiliateId: string;
  affiliateUserId: string;
  amountBdt: number;
  method: WithdrawalMethod;
  details: {
    bkashNumber?: string;
    accountName?: string;
    accountNumber?: string;
    bankName?: string;
    branch?: string;
  };
  status: WithdrawalStatus;
  commissionCount: number;
  adminNote: string;
  processedByUserId: string;
  requestedAt: Date;
  processedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const withdrawalSchema = new Schema<IWithdrawal>(
  {
    affiliateId: { type: String, required: true, index: true },
    affiliateUserId: { type: String, required: true, index: true },
    amountBdt: { type: Number, required: true, min: 1 },
    method: { type: String, required: true, enum: ['bkash', 'bank'] },
    details: {
      bkashNumber: { type: String, default: '', trim: true, maxlength: 20 },
      accountName: { type: String, default: '', trim: true, maxlength: 120 },
      accountNumber: { type: String, default: '', trim: true, maxlength: 40 },
      bankName: { type: String, default: '', trim: true, maxlength: 120 },
      branch: { type: String, default: '', trim: true, maxlength: 120 },
    },
    status: {
      type: String,
      required: true,
      enum: ['requested', 'paid', 'rejected'],
      default: 'requested',
      index: true,
    },
    commissionCount: { type: Number, default: 0 },
    adminNote: { type: String, default: '' },
    processedByUserId: { type: String, default: '' },
    requestedAt: { type: Date, default: Date.now },
    processedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'withdrawals' },
);

export const Withdrawal: Model<IWithdrawal> =
  (mongoose.models.Withdrawal as Model<IWithdrawal>) ||
  mongoose.model<IWithdrawal>('Withdrawal', withdrawalSchema);
