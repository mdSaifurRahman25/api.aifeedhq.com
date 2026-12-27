import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AuditLog } from '../../modules/admin/auditLog.model.js';
import { Tenant } from '../../modules/tenants/tenants.model.js';
import mongoose from 'mongoose';
import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { PlatformRole } from '../../core/userLookup.js';
import {
  listZeoToolClonedVoices,
  listZeoToolVoices,
  synthesizeSpeech,
  TtsOverrideConfig,
} from '../content/tts.service.js';
import { PlanCode } from '../billing/billing.model.js';
import { TenantStatus } from '../tenants/tenants.model.js';
import {
  getTenantDiagnostics,
  grantTenantCreditsForAdmin,
  listAuditLogs,
  listPlatformUsers,
  listRecentCreditGrantsForAdmin,
  listTenantsForAdmin,
  overrideTenantQuotaForAdmin,
  retryFailedPostLog,
  updateTenantStatus,
  updateUserPlatformRole,
} from './admin.service.js';
import {
  getMediaStorageSummary,
  runMediaRetentionCleanup,
} from './mediaCleanup.service.js';
import {
  adminProcessWithdrawal,
  adminUpdateAffiliate,
  adminUpdateCommissionStatus,
  listAdminAffiliateDashboard,
} from '../affiliates/affiliate.service.js';
import {
  createAdminCoupon,
  listAdminCoupons,
  updateAdminCoupon,
} from '../affiliates/coupon.service.js';
import { grantPoolCredits } from '../billing/credit.service.js';
import {
  getAdminTelegramWebhookInfo,
  registerAdminTelegramWebhook,
} from '../telegram/telegram.service.js';
import {
  getAdminCostSummary,
  getEffectiveAiPlatformSettings,
  UpdateAiSettingsInput,
  updateAiPlatformSettings,
} from './platformSettings.service.js';

export async function listAdminTenantsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 20);
    const data = await listTenantsForAdmin(search, page, limit);
    sendApiSuccess(req, res, data);
  } catch (err) {
    sendControllerError(res, err, 'Failed to list organizations');
  }
}

export async function getTenantDiagnosticsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const tenantId = String(req.params.tenantId || '');
    const diagnostics = await getTenantDiagnostics(tenantId);
    sendApiSuccess(req, res, diagnostics);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load organization diagnostics');
  }
}

export async function retryPostJobHandler(req: Request, res: Response): Promise<void> {
  try {
    const postLogId = String(req.params.postLogId || '');
    const job = await retryFailedPostLog({
      postLogId,
      actorUserId: req.auth!.user.id,
      actorRole: req.auth!.user.platformRole,
      ip: req.ip,
    });
    sendApiSuccess(req, res, { job });
  } catch (err) {
    sendControllerError(res, err, 'Failed to retry post job');
  }
}

export async function updateTenantStatusHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const tenantId = String(req.params.tenantId || '');
    const body = (req.body || {}) as { status?: TenantStatus; reason?: string };
    const tenant = await updateTenantStatus({
      tenantId,
      status: body.status as TenantStatus,
      reason: body.reason,
      actorUserId: req.auth!.user.id,
      actorRole: req.auth!.user.platformRole,
      ip: req.ip,
    });
    sendApiSuccess(req, res, { tenant });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update organization status');
  }
}

export async function listAuditLogsHandler(req: Request, res: Response): Promise<void> {
  try {
    const limit = Number(req.query.limit) || 20;
    const page = Number(req.query.page) || 1;
    const data = await listAuditLogs(limit, page);
    sendApiSuccess(req, res, data);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load audit logs');
  }
}

export async function listPlatformUsersHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 20);
    const data = await listPlatformUsers(search, page, limit);
    sendApiSuccess(req, res, data);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load platform users');
  }
}

export async function updatePlatformUserRoleHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const targetUserId = String(req.params.userId || '');
    const body = (req.body || {}) as { platformRole?: PlatformRole };
    const user = await updateUserPlatformRole({
      targetUserId,
      platformRole: body.platformRole as PlatformRole,
      actorUserId: req.auth!.user.id,
      actorRole: req.auth!.user.platformRole,
      ip: req.ip,
    });
    sendApiSuccess(req, res, { user });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update user platform role');
  }
}

export async function overrideTenantQuotaHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const tenantId = String(req.params.tenantId || '');
    const body = (req.body || {}) as { postLimit?: number; replyLimit?: number };
    const usage = await overrideTenantQuotaForAdmin({
      tenantId,
      postLimit: body.postLimit,
      replyLimit: body.replyLimit,
      actorUserId: req.auth!.user.id,
      actorRole: req.auth!.user.platformRole,
      ip: req.ip,
    });
    sendApiSuccess(req, res, { usage });
  } catch (err) {
    sendControllerError(res, err, 'Failed to override organization quota');
  }
}

export async function grantTenantCreditsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const paramTenantId =
      typeof req.params.tenantId === 'string' ? req.params.tenantId.trim() : '';
    const body = (req.body || {}) as {
      tenantId?: string;
      userEmail?: string;
      addPosts?: number;
      addReplies?: number;
      promoPlanCode?: PlanCode;
      promoDurationDays?: number;
      note?: string;
    };

    const result = await grantTenantCreditsForAdmin({
      tenantId: paramTenantId || body.tenantId,
      userEmail: body.userEmail,
      addPosts: body.addPosts,
      addReplies: body.addReplies,
      promoPlanCode: body.promoPlanCode,
      promoDurationDays: body.promoDurationDays,
      note: body.note,
      actorUserId: req.auth!.user.id,
      actorRole: req.auth!.user.platformRole,
      ip: req.ip,
    });

    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to grant credits to organization');
  }
}

export async function listRecentCreditGrantsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const limit = Number(req.query.limit) || 15;
    const page = Number(req.query.page) || 1;
    const data = await listRecentCreditGrantsForAdmin(limit, page);
    sendApiSuccess(req, res, data);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load recent credit grants');
  }
}

export async function getAiSettingsHandler(req: Request, res: Response): Promise<void> {
  try {
    const settings = await getEffectiveAiPlatformSettings({ bypassCache: true });
    sendApiSuccess(req, res, { settings });
  } catch (err) {
    sendControllerError(res, err, 'Failed to load AI model settings');
  }
}

export async function updateAiSettingsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const settings = await updateAiPlatformSettings({
      input: (req.body || {}) as UpdateAiSettingsInput,
      actorUserId: req.auth!.user.id,
      actorRole: req.auth!.user.platformRole,
      ip: req.ip,
    });
    sendApiSuccess(req, res, { settings });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update AI model settings');
  }
}

export async function getAdminCostSummaryHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const days = Number(req.query.days) || 30;
    const summary = await getAdminCostSummary(days);
    sendApiSuccess(req, res, { costs: summary });
  } catch (err) {
    sendControllerError(res, err, 'Failed to aggregate AI generation costs');
  }
}

export async function testTtsVoiceHandler(
  req: Request,
  res: Response,
): Promise<void> {
  const tempPath = path.join(os.tmpdir(), `aifeedhq-tts-test-${crypto.randomUUID()}.mp3`);
  try {
    const body = (req.body || {}) as TtsOverrideConfig & { text?: string };
    const sampleText =
      (typeof body.text === 'string' && body.text.trim().slice(0, 400)) ||
      'আসসালামু আলাইকুম, দ্য ওয়েলথ ব্লুপ্রিন্ট থেকে স্মার্ট ফাইন্যান্স টিপসে স্বাগতম।';

    const result = await synthesizeSpeech(sampleText, tempPath, {
      ...(body.ttsProvider ? { ttsProvider: body.ttsProvider } : {}),
      ...(body.ttsEdgeVoice ? { ttsEdgeVoice: body.ttsEdgeVoice } : {}),
      ...(typeof body.ttsFishAudioVoiceId === 'string'
        ? { ttsFishAudioVoiceId: body.ttsFishAudioVoiceId }
        : {}),
      ...(body.ttsFishAudioModel ? { ttsFishAudioModel: body.ttsFishAudioModel } : {}),
      ...(typeof body.ttsElevenLabsVoiceId === 'string'
        ? { ttsElevenLabsVoiceId: body.ttsElevenLabsVoiceId }
        : {}),
      ...(body.ttsElevenLabsModelId
        ? { ttsElevenLabsModelId: body.ttsElevenLabsModelId }
        : {}),
      ...(typeof body.ttsZeoToolVoiceId === 'string'
        ? { ttsZeoToolVoiceId: body.ttsZeoToolVoiceId }
        : {}),
      ...(body.ttsZeoToolModelId ? { ttsZeoToolModelId: body.ttsZeoToolModelId } : {}),
    });

    const mp3Buffer = await fs.readFile(tempPath);
    const audioDataUrl = `data:audio/mpeg;base64,${mp3Buffer.toString('base64')}`;

    sendApiSuccess(req, res, {
      provider: result.provider,
      voice: result.voice || '',
      usedFallback: Boolean(result.usedFallback),
      audioDataUrl,
    });
  } catch (err) {
    sendControllerError(res, err, 'Failed to synthesize voice preview');
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export async function listZeoToolVoicesHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const language =
      typeof req.query.language === 'string' ? req.query.language.trim() : undefined;
    const search =
      typeof req.query.search === 'string' ? req.query.search.trim() : undefined;
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 200;

    const [catalogRes, clonesRes] = await Promise.allSettled([
      listZeoToolVoices({ language, search, limit }),
      listZeoToolClonedVoices(),
    ]);

    if (catalogRes.status === 'rejected' && clonesRes.status === 'rejected') {
      throw catalogRes.reason;
    }

    const catalog =
      catalogRes.status === 'fulfilled'
        ? catalogRes.value
        : { total: 0, count: 0, voices: [] };
    const allClones = clonesRes.status === 'fulfilled' ? clonesRes.value : [];
    const q = search?.toLowerCase() || '';
    const clones = q
      ? allClones.filter(
          (c) =>
            c.voice_name.toLowerCase().includes(q) ||
            c.voice_id.toLowerCase().includes(q) ||
            c.language.toLowerCase().includes(q),
        )
      : allClones;

    sendApiSuccess(req, res, {
      ...catalog,
      clones,
    });
  } catch (err) {
    sendControllerError(res, err, 'Failed to fetch ZeoTool voice catalog');
  }
}

export async function getStorageSummaryHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const summary = await getMediaStorageSummary();
    sendApiSuccess(req, res, { storage: summary });
  } catch (err) {
    sendControllerError(res, err, 'Failed to inspect media storage summary');
  }
}

export async function runStorageCleanNowHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as { ignoreAgeLimit?: boolean; tenantId?: string };
    const result = await runMediaRetentionCleanup({
      ignoreAgeLimit: Boolean(body.ignoreAgeLimit),
      ...(typeof body.tenantId === 'string' && body.tenantId.trim()
        ? { tenantId: body.tenantId.trim() }
        : {}),
      actorUserId: req.auth!.user.id,
      actorRole: req.auth!.user.platformRole,
      ip: req.ip,
      throwOnLockConflict: true,
    });
    const summary = await getMediaStorageSummary();
    sendApiSuccess(req, res, { cleanup: result, storage: summary });
  } catch (err) {
    sendControllerError(res, err, 'Failed to clean expired media files');
  }
}

export async function adminGrantAiCreditsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      tenantId?: string;
      amount?: number;
      pool?: 'subscription' | 'topup';
      note?: string;
    };
    const tenantId = String(req.params.tenantId || body.tenantId || '').trim();
    const amount = Math.round(Number(body.amount || 0));
    if (!tenantId || !mongoose.Types.ObjectId.isValid(tenantId) || !Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
      throw new AppError(
        'Valid tenantId and positive amount (<= 1,000,000) are required',
        400,
        'VALIDATION_ERROR',
      );
    }
    const tenant = await Tenant.findById(tenantId);
    if (!tenant) {
      throw new AppError('Organization not found', 404, 'NOT_FOUND');
    }
    const granted = await grantPoolCredits({
      tenantId,
      userId: req.auth!.user.id,
      pool: body.pool === 'subscription' ? 'subscription' : 'topup',
      type: 'admin_adjust',
      action: 'admin_credit_grant',
      amount,
      idempotencyKey: `admin-grant:${tenantId}:${Date.now()}:${crypto.randomUUID().slice(0, 6)}`,
      referenceType: 'admin',
      referenceId: req.auth!.user.id,
      description: body.note?.trim() || `Admin granted ${amount} AI credits.`,
    });
    await AuditLog.create({
      actorUserId: req.auth!.user.id,
      actorRole: req.auth!.user.platformRole,
      tenantId,
      action: 'ADMIN_AI_CREDITS_GRANTED',
      targetType: 'CreditWallet',
      targetId: tenantId,
      metadata: {
        amount,
        pool: body.pool === 'subscription' ? 'subscription' : 'topup',
        note: body.note?.trim() || '',
      },
      ip: req.ip || '',
    }).catch(() => undefined);
    sendApiSuccess(req, res, {
      wallet: {
        subscriptionCredits: granted.wallet.subscriptionCredits,
        topupCredits: granted.wallet.topupCredits,
        totalBalance: granted.wallet.subscriptionCredits + granted.wallet.topupCredits,
      },
    });
  } catch (err) {
    sendControllerError(res, err, 'Failed to grant AI credits');
  }
}

export async function listCouponsAdminHandler(req: Request, res: Response): Promise<void> {
  try {
    const coupons = await listAdminCoupons();
    sendApiSuccess(req, res, { coupons });
  } catch (err) {
    sendControllerError(res, err, 'Failed to list coupons');
  }
}

export async function createCouponAdminHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      code?: string;
      discountPercent?: number;
      expiresAt?: string;
      maxRedemptions?: number | null;
      description?: string;
      affiliateCodeOrId?: string;
    };
    const coupon = await createAdminCoupon({
      code: body.code || '',
      discountPercent: Number(body.discountPercent || 0),
      expiresAt: body.expiresAt,
      maxRedemptions: body.maxRedemptions,
      description: body.description,
      affiliateCodeOrId: body.affiliateCodeOrId,
      actorUserId: req.auth!.user.id,
    });
    sendApiSuccess(req, res, { coupon }, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to create coupon');
  }
}

export async function updateCouponAdminHandler(req: Request, res: Response): Promise<void> {
  try {
    const couponId = String(req.params.couponId || '');
    const body = (req.body || {}) as {
      active?: boolean;
      discountPercent?: number;
      maxRedemptions?: number | null;
    };
    const coupon = await updateAdminCoupon(couponId, body);
    sendApiSuccess(req, res, { coupon });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update coupon');
  }
}

export async function listAffiliatesAdminHandler(req: Request, res: Response): Promise<void> {
  try {
    const affPage = Number(req.query.affPage || 1);
    const commPage = Number(req.query.commPage || 1);
    const wdPage = Number(req.query.wdPage || 1);
    const limit = Number(req.query.limit || 20);
    const data = await listAdminAffiliateDashboard({ affPage, commPage, wdPage, limit });
    sendApiSuccess(req, res, data);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load affiliate dashboard');
  }
}

export async function updateAffiliateAdminHandler(req: Request, res: Response): Promise<void> {
  try {
    const affiliateId = String(req.params.affiliateId || '');
    const body = (req.body || {}) as { status?: 'active' | 'suspended'; commissionPercent?: number };
    const affiliate = await adminUpdateAffiliate(affiliateId, body);
    sendApiSuccess(req, res, { affiliate });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update affiliate');
  }
}

export async function updateCommissionAdminHandler(req: Request, res: Response): Promise<void> {
  try {
    const commissionId = String(req.params.commissionId || '');
    const body = (req.body || {}) as { status?: 'approved' | 'rejected'; adminNote?: string };
    const commission = await adminUpdateCommissionStatus(
      commissionId,
      body.status === 'rejected' ? 'rejected' : 'approved',
      body.adminNote || '',
    );
    sendApiSuccess(req, res, { commission });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update commission');
  }
}

export async function processWithdrawalAdminHandler(req: Request, res: Response): Promise<void> {
  try {
    const withdrawalId = String(req.params.withdrawalId || '');
    const body = (req.body || {}) as { action?: 'paid' | 'rejected'; adminNote?: string };
    const withdrawal = await adminProcessWithdrawal({
      withdrawalId,
      action: body.action === 'rejected' ? 'rejected' : 'paid',
      actorUserId: req.auth!.user.id,
      adminNote: body.adminNote,
    });
    sendApiSuccess(req, res, { withdrawal });
  } catch (err) {
    sendControllerError(res, err, 'Failed to process withdrawal');
  }
}

export async function getTelegramWebhookAdminHandler(req: Request, res: Response): Promise<void> {
  try {
    const info = await getAdminTelegramWebhookInfo();
    sendApiSuccess(req, res, info);
  } catch (err) {
    sendControllerError(res, err, 'Failed to inspect Telegram webhook');
  }
}

export async function setTelegramWebhookAdminHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as { webhookUrl?: string };
    const url = body.webhookUrl?.trim() || '';
    if (!url) {
      throw new AppError('webhookUrl is required', 400, 'VALIDATION_ERROR');
    }
    const info = await registerAdminTelegramWebhook(url);
    sendApiSuccess(req, res, info);
  } catch (err) {
    sendControllerError(res, err, 'Failed to register Telegram webhook');
  }
}
