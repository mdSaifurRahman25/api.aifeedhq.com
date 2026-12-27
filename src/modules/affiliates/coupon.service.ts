import mongoose from 'mongoose';
import { AppError } from '../../core/errors.js';
import {
  Affiliate,
  Coupon,
  CouponRedemption,
  ICoupon,
} from './affiliate.model.js';

const COUPON_CODE_PATTERN = /^[A-Z0-9_-]{3,40}$/;
const MIN_CHARGE_BDT = 5;
const MIN_CHARGE_USD = 0.5;

export interface CouponDiscountPreview {
  couponId: string;
  code: string;
  discountPercent: number;
  originalAmount: number;
  discountAmount: number;
  finalAmount: number;
  currency: 'BDT' | 'USD';
  affiliateId: string;
}

export async function validateAndCalculateCoupon(params: {
  code: string;
  originalAmount: number;
  currency: 'BDT' | 'USD';
}): Promise<CouponDiscountPreview> {
  const normalized = params.code.trim().toUpperCase();
  if (!COUPON_CODE_PATTERN.test(normalized)) {
    throw new AppError('Invalid coupon code format', 400, 'VALIDATION_ERROR');
  }

  const coupon = await Coupon.findOne({ code: normalized });
  if (!coupon) {
    throw new AppError('Coupon code not found', 404, 'NOT_FOUND');
  }
  if (!coupon.active) {
    throw new AppError('This coupon is no longer active', 400, 'VALIDATION_ERROR');
  }
  if (coupon.expiresAt && coupon.expiresAt.getTime() < Date.now()) {
    throw new AppError('This coupon has expired', 400, 'VALIDATION_ERROR');
  }
  if (
    typeof coupon.maxRedemptions === 'number' &&
    coupon.maxRedemptions > 0 &&
    coupon.usedCount >= coupon.maxRedemptions
  ) {
    throw new AppError('This coupon has reached its maximum usage limit', 400, 'VALIDATION_ERROR');
  }

  const rawDiscount = (params.originalAmount * coupon.discountPercent) / 100;
  const discountAmount =
    params.currency === 'BDT'
      ? Math.floor(rawDiscount)
      : Math.round(rawDiscount * 100) / 100;
  const finalAmount =
    params.currency === 'BDT'
      ? Math.max(MIN_CHARGE_BDT, Math.round(params.originalAmount - discountAmount))
      : Math.max(MIN_CHARGE_USD, Math.round((params.originalAmount - discountAmount) * 100) / 100);

  return {
    couponId: coupon._id.toString(),
    code: coupon.code,
    discountPercent: coupon.discountPercent,
    originalAmount: params.originalAmount,
    discountAmount: Math.max(0, Math.round((params.originalAmount - finalAmount) * 100) / 100),
    finalAmount,
    currency: params.currency,
    affiliateId: coupon.affiliateId || '',
  };
}

export async function recordCouponRedemptionIfNeeded(params: {
  couponId?: string;
  code?: string;
  tenantId: string;
  userId?: string;
  paymentId: string;
  originalAmount: number;
  discountAmount: number;
  finalAmount: number;
  currency: 'BDT' | 'USD';
}): Promise<void> {
  if (!params.couponId || !params.code) return;

  const existing = await CouponRedemption.findOne({ paymentId: params.paymentId });
  if (existing) return;

  const coupon = await Coupon.findById(params.couponId);
  if (!coupon) return;

  try {
    await CouponRedemption.create({
      couponId: coupon._id.toString(),
      code: coupon.code,
      tenantId: params.tenantId,
      userId: params.userId || '',
      paymentId: params.paymentId,
      discountPercent: coupon.discountPercent,
      originalAmount: params.originalAmount,
      discountAmount: params.discountAmount,
      finalAmount: params.finalAmount,
      currency: params.currency,
    });
  } catch {
    return;
  }

  await Coupon.updateOne(
    {
      _id: coupon._id,
      $or: [
        { maxRedemptions: null },
        { maxRedemptions: { $lte: 0 } },
        { $expr: { $lt: ['$usedCount', '$maxRedemptions'] } },
      ],
    },
    { $inc: { usedCount: 1 } },
  );
}

export async function createAdminCoupon(params: {
  code: string;
  discountPercent: number;
  expiresAt?: string;
  maxRedemptions?: number | null;
  description?: string;
  affiliateCodeOrId?: string;
  actorUserId: string;
}): Promise<ICoupon> {
  const code = params.code.trim().toUpperCase();
  if (!COUPON_CODE_PATTERN.test(code)) {
    throw new AppError(
      'Coupon code must be 3–40 characters (A-Z, 0-9, -, _).',
      400,
      'VALIDATION_ERROR',
    );
  }
  const discountPercent = Math.round(Number(params.discountPercent));
  if (!Number.isFinite(discountPercent) || discountPercent < 1 || discountPercent > 99) {
    throw new AppError('discountPercent must be between 1 and 99.', 400, 'VALIDATION_ERROR');
  }

  let affiliateId = '';
  if (params.affiliateCodeOrId?.trim()) {
    const ref = params.affiliateCodeOrId.trim();
    const aff = await Affiliate.findOne({
      $or: [
        ...(mongoose.Types.ObjectId.isValid(ref) ? [{ _id: ref }] : []),
        { referralCode: ref.toUpperCase() },
      ],
    });
    if (!aff) {
      throw new AppError('Linked affiliate not found', 404, 'NOT_FOUND');
    }
    affiliateId = aff._id.toString();
  }

  const expiresAt = params.expiresAt
    ? new Date(params.expiresAt)
    : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  if (Number.isNaN(expiresAt.getTime())) {
    throw new AppError('Invalid expiresAt date', 400, 'VALIDATION_ERROR');
  }

  return Coupon.create({
    code,
    discountPercent,
    active: true,
    expiresAt,
    maxRedemptions:
      typeof params.maxRedemptions === 'number' && params.maxRedemptions > 0
        ? Math.round(params.maxRedemptions)
        : null,
    usedCount: 0,
    description: (params.description || '').trim().slice(0, 240),
    createdByUserId: params.actorUserId,
    affiliateId,
  });
}

export async function listAdminCoupons() {
  const coupons = await Coupon.find({}).sort({ createdAt: -1 }).limit(100).lean();
  return coupons.map((c) => ({
    id: c._id.toString(),
    code: c.code,
    discountPercent: c.discountPercent,
    active: c.active,
    expiresAt: c.expiresAt,
    maxRedemptions: c.maxRedemptions,
    usedCount: c.usedCount,
    description: c.description,
    affiliateId: c.affiliateId,
    createdAt: c.createdAt,
  }));
}

export async function updateAdminCoupon(
  couponId: string,
  patch: { active?: boolean; discountPercent?: number; maxRedemptions?: number | null },
) {
  if (!mongoose.Types.ObjectId.isValid(couponId)) {
    throw new AppError('Invalid coupon ID', 400, 'VALIDATION_ERROR');
  }
  const update: Record<string, unknown> = {};
  if (typeof patch.active === 'boolean') update.active = patch.active;
  if (typeof patch.discountPercent === 'number') {
    const pct = Math.round(patch.discountPercent);
    if (pct < 1 || pct > 99) {
      throw new AppError('discountPercent must be 1–99', 400, 'VALIDATION_ERROR');
    }
    update.discountPercent = pct;
  }
  if (patch.maxRedemptions !== undefined) {
    update.maxRedemptions =
      typeof patch.maxRedemptions === 'number' && patch.maxRedemptions > 0
        ? Math.round(patch.maxRedemptions)
        : null;
  }
  const updated = await Coupon.findByIdAndUpdate(couponId, { $set: update }, { returnDocument: 'after' });
  if (!updated) {
    throw new AppError('Coupon not found', 404, 'NOT_FOUND');
  }
  return updated;
}
