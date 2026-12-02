import { Request, Response } from 'express';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { PlatformRole } from '../../core/userLookup.js';
import { TenantStatus } from '../tenants/tenants.model.js';
import {
  getTenantDiagnostics,
  listAuditLogs,
  listPlatformUsers,
  listTenantsForAdmin,
  overrideTenantQuotaForAdmin,
  retryFailedPostLog,
  updateTenantStatus,
  updateUserPlatformRole,
} from './admin.service.js';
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
    const tenants = await listTenantsForAdmin(search);
    sendApiSuccess(req, res, { tenants });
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
    const limit = Number(req.query.limit) || 50;
    const logs = await listAuditLogs(limit);
    sendApiSuccess(req, res, { logs });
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
    const users = await listPlatformUsers(search);
    sendApiSuccess(req, res, { users });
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
