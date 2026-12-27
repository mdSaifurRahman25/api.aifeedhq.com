import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { AppError } from '../../core/errors.js';
import { getEffectiveAiPlatformSettings } from '../admin/platformSettings.service.js';
import { PaymentTransaction } from '../billing/billing.model.js';
import { USD_TO_BDT_RATE } from '../billing/credit.service.js';
import {
  Affiliate,
  AffiliateStatus,
  Commission,
  CommissionStatus,
  Coupon,
  IAffiliate,
  IWithdrawal,
  Referral,
  Withdrawal,
  WithdrawalMethod,
} from './affiliate.model.js';

export const REFERRAL_VALIDITY_DAYS = 30;
export const WITHDRAWAL_MINIMUM_BDT = Number(process.env.AFFILIATE_MIN_WITHDRAWAL_BDT) || 6250;

function generateUniqueReferralCode(seed = ''): string {
  const prefix = seed
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 4);
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix || 'AIF'}${rand}`.slice(0, 20);
}

export async function joinAffiliateProgram(params: {
  userId: string;
  tenantId: string;
  userName?: string;
}): Promise<IAffiliate> {
  const existing = await Affiliate.findOne({ userId: params.userId });
  if (existing) return existing;

  const settings = await getEffectiveAiPlatformSettings();
  const defaultPercent = settings.affiliateDefaultCommissionPercent || 10;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const referralCode = generateUniqueReferralCode(params.userName || 'AIF');
    try {
      return await Affiliate.create({
        userId: params.userId,
        tenantId: params.tenantId,
        referralCode,
        status: 'active',
        commissionPercent: defaultPercent,
      });
    } catch {
      // Retry on rare code collision
    }
  }
  throw new AppError('Could not allocate unique referral code; please retry.', 500, 'INTERNAL_ERROR');
}

export async function captureReferralAttribution(params: {
  referralCode: string;
  referredUserId: string;
  referredTenantId: string;
}): Promise<{ captured: boolean; reason?: string }> {
  const code = params.referralCode.trim().toUpperCase();
  if (!code) return { captured: false, reason: 'empty_code' };

  const affiliate = await Affiliate.findOne({ referralCode: code, status: 'active' });
  if (!affiliate) return { captured: false, reason: 'affiliate_not_found' };
  if (affiliate.userId === params.referredUserId) {
    return { captured: false, reason: 'self_referral' };
  }

  const existing = await Referral.findOne({ referredUserId: params.referredUserId });
  if (existing) return { captured: false, reason: 'already_referred' };

  try {
    await Referral.create({
      affiliateId: affiliate._id.toString(),
      affiliateUserId: affiliate.userId,
      referredUserId: params.referredUserId,
      referredTenantId: params.referredTenantId,
      referralCode: affiliate.referralCode,
      status: 'captured',
    });
    return { captured: true };
  } catch {
    return { captured: false, reason: 'already_referred' };
  }
}

/**
 * Records first-purchase affiliate commission idempotently (coupon takes priority, else 30-day referral).
 */
export async function recordAffiliateCommissionForPayment(paymentId: string): Promise<void> {
  const payment = await PaymentTransaction.findById(paymentId);
  if (!payment || payment.status !== 'succeeded') return;
  const buyerUserId = payment.userId || payment.tenantId;
  if (!buyerUserId) return;

  const existingForBuyer = await Commission.findOne({
    $or: [{ referredUserId: buyerUserId }, { paymentId: payment._id.toString() }],
  });
  if (existingForBuyer) return;

  let affiliate: IAffiliate | null = null;
  let attributionSource: 'coupon' | 'referral' = 'referral';
  let referralId = '';
  let couponId = '';

  if (payment.couponId) {
    const coupon = await Coupon.findById(payment.couponId);
    if (coupon?.affiliateId) {
      const candidate = await Affiliate.findById(coupon.affiliateId);
      if (candidate && candidate.status === 'active' && candidate.userId !== buyerUserId) {
        affiliate = candidate;
        attributionSource = 'coupon';
        couponId = coupon._id.toString();
      }
    }
  }

  if (!affiliate) {
    const referral = await Referral.findOne({
      $or: [{ referredUserId: buyerUserId }, { referredTenantId: payment.tenantId }],
    });
    if (referral) {
      const ageMs = Date.now() - referral.createdAt.getTime();
      if (ageMs <= REFERRAL_VALIDITY_DAYS * 24 * 60 * 60 * 1000) {
        const candidate = await Affiliate.findById(referral.affiliateId);
        if (candidate && candidate.status === 'active' && candidate.userId !== buyerUserId) {
          affiliate = candidate;
          attributionSource = 'referral';
          referralId = referral._id.toString();
        }
      }
    }
  }

  if (!affiliate) return;

  const baseAmountUsd =
    payment.currency === 'BDT'
      ? Math.round((payment.amount / USD_TO_BDT_RATE) * 100) / 100
      : payment.amount;
  const baseAmountBdt =
    payment.currency === 'BDT'
      ? payment.amount
      : Math.round(payment.amount * USD_TO_BDT_RATE);
  const commissionAmountBdt = Math.round((baseAmountBdt * affiliate.commissionPercent) / 100);
  if (commissionAmountBdt <= 0) return;

  try {
    await Commission.create({
      affiliateId: affiliate._id.toString(),
      affiliateUserId: affiliate.userId,
      referredUserId: buyerUserId,
      referredTenantId: payment.tenantId,
      paymentId: payment._id.toString(),
      referralId,
      couponId,
      attributionSource,
      commissionPercent: affiliate.commissionPercent,
      baseAmountUsd,
      commissionAmountBdt,
      status: 'pending',
    });

    if (referralId) {
      await Referral.updateOne(
        { _id: referralId, status: 'captured' },
        { $set: { status: 'converted', convertedAt: new Date() } },
      );
    }
  } catch {
    // Idempotent duplicate protection
  }
}

export async function getAffiliateOverview(
  userId: string,
  options?: { commPage?: number; wdPage?: number; limit?: number },
) {
  const affiliate = await Affiliate.findOne({ userId }).lean();
  if (!affiliate) {
    return { enrolled: false, affiliate: null, minWithdrawalBdt: WITHDRAWAL_MINIMUM_BDT };
  }

  const affId = affiliate._id.toString();
  const safeLimit = Math.min(100, Math.max(1, Math.round(options?.limit || 15)));
  const commPage = Math.max(1, Math.round(options?.commPage || 1));
  const wdPage = Math.max(1, Math.round(options?.wdPage || 1));

  const [
    referralsCount,
    convertedCount,
    commTotal,
    wdTotal,
    commissions,
    withdrawals,
    allCommStats,
  ] = await Promise.all([
    Referral.countDocuments({ affiliateId: affId }),
    Referral.countDocuments({ affiliateId: affId, status: 'converted' }),
    Commission.countDocuments({ affiliateId: affId }),
    Withdrawal.countDocuments({ affiliateId: affId }),
    Commission.find({ affiliateId: affId })
      .sort({ createdAt: -1 })
      .skip((commPage - 1) * safeLimit)
      .limit(safeLimit)
      .lean(),
    Withdrawal.find({ affiliateId: affId })
      .sort({ createdAt: -1 })
      .skip((wdPage - 1) * safeLimit)
      .limit(safeLimit)
      .lean(),
    Commission.find({ affiliateId: affId })
      .select('status withdrawalId commissionAmountBdt')
      .lean(),
  ]);

  let pendingBdt = 0;
  let approvedAvailableBdt = 0;
  let paidBdt = 0;

  for (const c of allCommStats) {
    if (c.status === 'pending') pendingBdt += c.commissionAmountBdt;
    else if (c.status === 'approved' && !c.withdrawalId) approvedAvailableBdt += c.commissionAmountBdt;
    else if (c.status === 'paid') paidBdt += c.commissionAmountBdt;
  }

  return {
    enrolled: true,
    affiliate: {
      id: affId,
      referralCode: affiliate.referralCode,
      status: affiliate.status,
      commissionPercent: affiliate.commissionPercent,
      createdAt: affiliate.createdAt,
    },
    stats: {
      referralsCount,
      convertedCount,
      pendingBdt,
      approvedAvailableBdt,
      paidBdt,
    },
    minWithdrawalBdt: WITHDRAWAL_MINIMUM_BDT,
    commissions: commissions.map((c) => ({
      id: c._id.toString(),
      attributionSource: c.attributionSource,
      commissionPercent: c.commissionPercent,
      baseAmountUsd: c.baseAmountUsd,
      commissionAmountBdt: c.commissionAmountBdt,
      status: c.status,
      withdrawalId: c.withdrawalId,
      createdAt: c.createdAt,
    })),
    withdrawals: withdrawals.map((w) => ({
      id: w._id.toString(),
      amountBdt: w.amountBdt,
      method: w.method,
      status: w.status,
      commissionCount: w.commissionCount,
      adminNote: w.adminNote,
      requestedAt: w.requestedAt,
      processedAt: w.processedAt,
    })),
    commissionsPagination: {
      page: commPage,
      limit: safeLimit,
      totalCount: commTotal,
      totalPages: Math.max(1, Math.ceil(commTotal / safeLimit)),
    },
    withdrawalsPagination: {
      page: wdPage,
      limit: safeLimit,
      totalCount: wdTotal,
      totalPages: Math.max(1, Math.ceil(wdTotal / safeLimit)),
    },
  };
}

export async function requestAffiliateWithdrawal(params: {
  userId: string;
  method: WithdrawalMethod;
  details: IWithdrawal['details'];
}) {
  const affiliate = await Affiliate.findOne({ userId: params.userId, status: 'active' });
  if (!affiliate) {
    throw new AppError('Active affiliate account required', 403, 'FORBIDDEN');
  }
  const affId = affiliate._id.toString();

  if (params.method === 'bkash' && !params.details.bkashNumber?.trim()) {
    throw new AppError('bKash number is required', 400, 'VALIDATION_ERROR');
  }
  if (
    params.method === 'bank' &&
    (!params.details.accountName?.trim() ||
      !params.details.accountNumber?.trim() ||
      !params.details.bankName?.trim())
  ) {
    throw new AppError('Bank account name, number, and bank name are required', 400, 'VALIDATION_ERROR');
  }

  const pendingWithdrawalId = new mongoose.Types.ObjectId();
  const pendingWithdrawalIdStr = pendingWithdrawalId.toString();

  const candidateEligible = await Commission.find({
    affiliateId: affId,
    status: 'approved',
    withdrawalId: '',
  }).select('_id');
  const candidateIds = candidateEligible.map((c) => c._id);

  if (candidateIds.length > 0) {
    await Commission.updateMany(
      { _id: { $in: candidateIds }, affiliateId: affId, status: 'approved', withdrawalId: '' },
      { $set: { withdrawalId: pendingWithdrawalIdStr } },
    );
  }

  const claimed = await Commission.find({ withdrawalId: pendingWithdrawalIdStr });
  const totalAmount = claimed.reduce((sum, c) => sum + c.commissionAmountBdt, 0);
  if (claimed.length === 0 || totalAmount < WITHDRAWAL_MINIMUM_BDT) {
    if (claimed.length > 0) {
      await Commission.updateMany(
        { withdrawalId: pendingWithdrawalIdStr },
        { $set: { withdrawalId: '' } },
      );
    }
    throw new AppError(
      `Minimum withdrawal is ৳${WITHDRAWAL_MINIMUM_BDT}. Your approved balance is ৳${totalAmount}.`,
      400,
      'VALIDATION_ERROR',
    );
  }

  try {
    return await Withdrawal.create({
      _id: pendingWithdrawalId,
      affiliateId: affId,
      affiliateUserId: params.userId,
      amountBdt: totalAmount,
      method: params.method,
      details: params.details,
      status: 'requested',
      commissionCount: claimed.length,
      requestedAt: new Date(),
    });
  } catch (err) {
    await Commission.updateMany(
      { withdrawalId: pendingWithdrawalIdStr },
      { $set: { withdrawalId: '' } },
    ).catch(() => undefined);
    throw err;
  }
}

export async function listAdminAffiliateDashboard(options?: {
  affPage?: number;
  commPage?: number;
  wdPage?: number;
  limit?: number;
}) {
  const safeLimit = Math.min(100, Math.max(1, Math.round(options?.limit || 20)));
  const affPage = Math.max(1, Math.round(options?.affPage || 1));
  const commPage = Math.max(1, Math.round(options?.commPage || 1));
  const wdPage = Math.max(1, Math.round(options?.wdPage || 1));

  const [affTotal, commTotal, wdTotal, affiliates, commissions, withdrawals] =
    await Promise.all([
      Affiliate.countDocuments({}),
      Commission.countDocuments({}),
      Withdrawal.countDocuments({}),
      Affiliate.find({})
        .sort({ createdAt: -1 })
        .skip((affPage - 1) * safeLimit)
        .limit(safeLimit)
        .lean(),
      Commission.find({})
        .sort({ createdAt: -1 })
        .skip((commPage - 1) * safeLimit)
        .limit(safeLimit)
        .lean(),
      Withdrawal.find({})
        .sort({ createdAt: -1 })
        .skip((wdPage - 1) * safeLimit)
        .limit(safeLimit)
        .lean(),
    ]);

  return {
    affiliates: affiliates.map((a) => ({
      id: a._id.toString(),
      userId: a.userId,
      referralCode: a.referralCode,
      status: a.status,
      commissionPercent: a.commissionPercent,
      createdAt: a.createdAt,
    })),
    commissions: commissions.map((c) => ({
      id: c._id.toString(),
      affiliateId: c.affiliateId,
      attributionSource: c.attributionSource,
      commissionPercent: c.commissionPercent,
      baseAmountUsd: c.baseAmountUsd,
      commissionAmountBdt: c.commissionAmountBdt,
      status: c.status,
      withdrawalId: c.withdrawalId,
      createdAt: c.createdAt,
    })),
    withdrawals: withdrawals.map((w) => ({
      id: w._id.toString(),
      affiliateId: w.affiliateId,
      amountBdt: w.amountBdt,
      method: w.method,
      details: w.details,
      status: w.status,
      commissionCount: w.commissionCount,
      adminNote: w.adminNote,
      requestedAt: w.requestedAt,
      processedAt: w.processedAt,
    })),
    affiliatesPagination: {
      page: affPage,
      limit: safeLimit,
      totalCount: affTotal,
      totalPages: Math.max(1, Math.ceil(affTotal / safeLimit)),
    },
    commissionsPagination: {
      page: commPage,
      limit: safeLimit,
      totalCount: commTotal,
      totalPages: Math.max(1, Math.ceil(commTotal / safeLimit)),
    },
    withdrawalsPagination: {
      page: wdPage,
      limit: safeLimit,
      totalCount: wdTotal,
      totalPages: Math.max(1, Math.ceil(wdTotal / safeLimit)),
    },
  };
}

export async function adminUpdateAffiliate(
  affiliateId: string,
  patch: { status?: AffiliateStatus; commissionPercent?: number },
) {
  const update: Record<string, unknown> = {};
  if (patch.status === 'active' || patch.status === 'suspended') {
    update.status = patch.status;
  }
  if (typeof patch.commissionPercent === 'number') {
    const pct = Math.round(patch.commissionPercent);
    if (pct < 1 || pct > 99) {
      throw new AppError('commissionPercent must be 1–99', 400, 'VALIDATION_ERROR');
    }
    update.commissionPercent = pct;
  }
  if (!mongoose.Types.ObjectId.isValid(affiliateId)) {
    throw new AppError('Invalid affiliate ID', 400, 'VALIDATION_ERROR');
  }
  const updated = await Affiliate.findByIdAndUpdate(
    affiliateId,
    { $set: update },
    { returnDocument: 'after' },
  );
  if (!updated) throw new AppError('Affiliate not found', 404, 'NOT_FOUND');
  return updated;
}

export async function adminUpdateCommissionStatus(
  commissionId: string,
  status: Extract<CommissionStatus, 'approved' | 'rejected'>,
  adminNote = '',
) {
  if (!mongoose.Types.ObjectId.isValid(commissionId)) {
    throw new AppError('Invalid commission ID', 400, 'VALIDATION_ERROR');
  }
  const c = await Commission.findById(commissionId);
  if (!c) throw new AppError('Commission not found', 404, 'NOT_FOUND');
  if (c.status === 'paid') {
    throw new AppError('Paid commission cannot be modified', 400, 'VALIDATION_ERROR');
  }
  c.status = status;
  if (adminNote.trim()) c.adminNote = adminNote.trim().slice(0, 240);
  await c.save();
  return c;
}

export async function adminProcessWithdrawal(params: {
  withdrawalId: string;
  action: 'paid' | 'rejected';
  actorUserId: string;
  adminNote?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.withdrawalId)) {
    throw new AppError('Invalid withdrawal ID', 400, 'VALIDATION_ERROR');
  }
  const w = await Withdrawal.findById(params.withdrawalId);
  if (!w) throw new AppError('Withdrawal not found', 404, 'NOT_FOUND');
  if (w.status !== 'requested') {
    throw new AppError('Withdrawal already processed', 400, 'VALIDATION_ERROR');
  }

  w.status = params.action;
  w.processedByUserId = params.actorUserId;
  w.processedAt = new Date();
  if (params.adminNote?.trim()) w.adminNote = params.adminNote.trim().slice(0, 240);
  await w.save();

  if (params.action === 'paid') {
    await Commission.updateMany(
      { withdrawalId: w._id.toString() },
      { $set: { status: 'paid' } },
    );
  } else {
    await Commission.updateMany(
      { withdrawalId: w._id.toString() },
      { $set: { withdrawalId: '' } },
    );
  }

  return w;
}
