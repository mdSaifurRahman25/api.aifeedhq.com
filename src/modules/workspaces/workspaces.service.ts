import mongoose from 'mongoose';
import { encryptSecret } from '../../core/crypto.js';
import { AppError } from '../../core/errors.js';
import { isValidIanaTimeZone } from '../../core/timezone.js';
import { assertWorkspaceQuotaAvailable } from '../billing/quota.service.js';
import { SocialChannel } from '../channels/channels.model.js';
import { syncLegacyFacebookChannelFromWorkspace } from '../channels/channels.service.js';
import { UserProfile } from '../profile/profile.model.js';
import { IWorkspaceConfig, WorkspaceConfig } from './workspaces.model.js';

export interface WorkspaceInputBody {
  workspaceId?: string;
  name?: string;
  timezone?: string;
  googleSheetId?: string;
  googleDocBrainId?: string;
  fbPageId?: string;
  fbPageAccessToken?: string;
  webhookVerifyToken?: string;
  autoPostEnabled?: boolean;
  autoCommentReplyEnabled?: boolean;
  autoInboxReplyEnabled?: boolean;
}

interface WorkspaceUpdateFields {
  name?: string;
  timezone?: string;
  googleSheetId?: string;
  googleDocBrainId?: string;
  fbPageId?: string;
  fbPageAccessToken?: string;
  webhookVerifyToken?: string;
  autoPostEnabled?: boolean;
  autoCommentReplyEnabled?: boolean;
  autoInboxReplyEnabled?: boolean;
}

function buildUpdateFields(body: WorkspaceInputBody): WorkspaceUpdateFields {
  const updateFields: WorkspaceUpdateFields = {};
  if (typeof body.name === 'string' && body.name.trim()) {
    updateFields.name = body.name.trim();
  }
  if (typeof body.timezone === 'string') {
    const cleanTz = body.timezone.trim();
    if (cleanTz && !isValidIanaTimeZone(cleanTz)) {
      throw new AppError(
        'Invalid workspace IANA timezone (e.g. Asia/Dhaka, America/New_York)',
        400,
        'VALIDATION_ERROR',
      );
    }
    updateFields.timezone = cleanTz;
  }
  if (typeof body.googleSheetId === 'string') {
    updateFields.googleSheetId = body.googleSheetId.trim();
  }
  if (typeof body.googleDocBrainId === 'string') {
    updateFields.googleDocBrainId = body.googleDocBrainId.trim();
  }
  if (typeof body.fbPageId === 'string') {
    updateFields.fbPageId = body.fbPageId.trim();
  }
  if (typeof body.webhookVerifyToken === 'string') {
    updateFields.webhookVerifyToken = body.webhookVerifyToken.trim();
  }
  if (typeof body.autoPostEnabled === 'boolean') {
    updateFields.autoPostEnabled = body.autoPostEnabled;
  }
  if (typeof body.autoCommentReplyEnabled === 'boolean') {
    updateFields.autoCommentReplyEnabled = body.autoCommentReplyEnabled;
  }
  if (typeof body.autoInboxReplyEnabled === 'boolean') {
    updateFields.autoInboxReplyEnabled = body.autoInboxReplyEnabled;
  }
  if (typeof body.fbPageAccessToken === 'string' && body.fbPageAccessToken.trim() !== '') {
    updateFields.fbPageAccessToken = encryptSecret(body.fbPageAccessToken.trim());
  }
  return updateFields;
}

/**
 * Resolves a workspace strictly scoped to `tenantId`.
 */
export async function resolveTenantWorkspace(
  tenantId: string,
  workspaceId?: string,
): Promise<IWorkspaceConfig | null> {
  const trimmedId = workspaceId?.trim();
  if (trimmedId) {
    if (!mongoose.Types.ObjectId.isValid(trimmedId)) {
      return null;
    }
    return WorkspaceConfig.findOne({ _id: trimmedId, tenantId });
  }
  return WorkspaceConfig.findOne({ tenantId }).sort({ createdAt: 1 });
}

/**
 * Resolves effective Google Sheet and Doc Brain IDs for a tenant workspace with env defaults.
 */
export async function resolveWorkspaceGoogleIds(
  tenantId: string,
  workspaceId?: string,
): Promise<{ googleSheetId: string; googleDocBrainId: string }> {
  const config = await resolveTenantWorkspace(tenantId, workspaceId);
  return {
    googleSheetId:
      config?.googleSheetId?.trim() || process.env.DEFAULT_GOOGLE_SHEET_ID?.trim() || '',
    googleDocBrainId:
      config?.googleDocBrainId?.trim() ||
      process.env.DEFAULT_GOOGLE_DOC_BRAIN_ID?.trim() ||
      '',
  };
}

/**
 * Resolves the effective IANA timezone for a workspace:
 * workspace override -> owner `UserProfile.timezone` -> caller/request timezone -> `'UTC'`.
 */
export async function resolveWorkspaceEffectiveTimeZone(
  workspace: IWorkspaceConfig | null | undefined,
  fallbackTimeZone?: string,
): Promise<string> {
  if (workspace?.timezone && isValidIanaTimeZone(workspace.timezone)) {
    return workspace.timezone.trim();
  }
  if (workspace?.userId) {
    const profile = await UserProfile.findOne({ userId: workspace.userId })
      .select({ timezone: 1 })
      .lean();
    if (profile?.timezone && isValidIanaTimeZone(profile.timezone)) {
      return profile.timezone.trim();
    }
  }
  if (fallbackTimeZone && isValidIanaTimeZone(fallbackTimeZone)) {
    return fallbackTimeZone.trim();
  }
  return 'UTC';
}

export async function listTenantWorkspaces(
  tenantId: string,
): Promise<IWorkspaceConfig[]> {
  return WorkspaceConfig.find({ tenantId }).sort({ createdAt: 1 });
}

export async function createWorkspace(
  tenantId: string,
  userId: string,
  body: WorkspaceInputBody,
): Promise<IWorkspaceConfig> {
  await assertWorkspaceQuotaAvailable(tenantId);

  const fbPageId = body.fbPageId?.trim() || '';

  if (fbPageId) {
    const duplicate = await WorkspaceConfig.findOne({ tenantId, fbPageId });
    if (duplicate) {
      throw new AppError(
        `Facebook Page ID ${fbPageId} is already connected in "${duplicate.name}".`,
        409,
        'CONFLICT',
      );
    }
  }

  const fields = buildUpdateFields(body);
  const created = await WorkspaceConfig.create({
    tenantId,
    userId,
    name: (typeof fields.name === 'string' && fields.name) || 'Facebook Page',
    timezone: fields.timezone ?? '',
    googleSheetId: fields.googleSheetId ?? '',
    googleDocBrainId: fields.googleDocBrainId ?? '',
    fbPageId,
    fbPageAccessToken: fields.fbPageAccessToken ?? '',
    webhookVerifyToken: fields.webhookVerifyToken ?? '',
    autoPostEnabled: fields.autoPostEnabled ?? false,
    autoCommentReplyEnabled: fields.autoCommentReplyEnabled ?? false,
    autoInboxReplyEnabled: fields.autoInboxReplyEnabled ?? false,
  });
  await syncLegacyFacebookChannelFromWorkspace(created);
  return created;
}

export async function updateWorkspace(
  tenantId: string,
  id: string,
  body: WorkspaceInputBody,
): Promise<IWorkspaceConfig> {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError('Invalid workspace ID', 400, 'VALIDATION_ERROR');
  }

  const fbPageId = body.fbPageId?.trim();
  if (fbPageId) {
    const duplicate = await WorkspaceConfig.findOne({
      tenantId,
      fbPageId,
      _id: { $ne: id },
    });
    if (duplicate) {
      throw new AppError(
        `Facebook Page ID ${fbPageId} is already used by "${duplicate.name}".`,
        409,
        'CONFLICT',
      );
    }
  }

  const fields = buildUpdateFields(body);
  const updated = await WorkspaceConfig.findOneAndUpdate(
    { _id: id, tenantId },
    { $set: fields },
    { returnDocument: 'after' },
  );

  if (!updated) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  await syncLegacyFacebookChannelFromWorkspace(updated);
  return updated;
}

export async function deleteWorkspace(tenantId: string, id: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError('Invalid workspace ID', 400, 'VALIDATION_ERROR');
  }

  const deleted = await WorkspaceConfig.findOneAndDelete({ _id: id, tenantId });
  if (!deleted) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  await SocialChannel.deleteMany({ tenantId, workspaceId: id });
}

export async function upsertLegacyWorkspace(
  tenantId: string,
  userId: string,
  body: WorkspaceInputBody,
): Promise<IWorkspaceConfig | null> {
  const existing = await resolveTenantWorkspace(tenantId, body.workspaceId);
  const fields = buildUpdateFields(body);

  if (!existing) {
    const created = await WorkspaceConfig.create({
      tenantId,
      userId,
      name: (typeof fields.name === 'string' && fields.name) || 'Primary Page',
      googleSheetId: fields.googleSheetId ?? '',
      googleDocBrainId: fields.googleDocBrainId ?? '',
      fbPageId: fields.fbPageId ?? '',
      fbPageAccessToken: fields.fbPageAccessToken ?? '',
      webhookVerifyToken: fields.webhookVerifyToken ?? '',
      autoPostEnabled: fields.autoPostEnabled ?? false,
      autoCommentReplyEnabled: fields.autoCommentReplyEnabled ?? false,
      autoInboxReplyEnabled: fields.autoInboxReplyEnabled ?? false,
    });
    await syncLegacyFacebookChannelFromWorkspace(created);
    return created;
  }

  const updated = await WorkspaceConfig.findOneAndUpdate(
    { _id: existing._id, tenantId },
    { $set: fields },
    { returnDocument: 'after' },
  );
  if (updated) {
    await syncLegacyFacebookChannelFromWorkspace(updated);
  }
  return updated;
}
