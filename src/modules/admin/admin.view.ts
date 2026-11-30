import { decryptSecret, maskSecret } from '../../core/crypto.js';
import { PlatformUserRecord } from '../../core/userLookup.js';
import { IPostLog } from '../posts/posts.model.js';
import { ITenant } from '../tenants/tenants.model.js';
import { IWorkspaceConfig } from '../workspaces/workspaces.model.js';
import { IAuditLog } from './auditLog.model.js';

export function serializeAdminTenantSummary(
  tenant: ITenant,
  counts: { workspaceCount: number; memberCount: number; failedJobsCount: number },
) {
  return {
    id: tenant._id.toString(),
    name: tenant.name,
    slug: tenant.slug,
    status: tenant.status,
    ownerUserId: tenant.ownerUserId,
    billingEmail: tenant.billingEmail,
    preferredCurrency: tenant.preferredCurrency,
    workspaceCount: counts.workspaceCount,
    memberCount: counts.memberCount,
    failedJobsCount: counts.failedJobsCount,
    createdAt: tenant.createdAt,
  };
}

/**
 * Strictly masks tokens so PLATFORM_OPERATOR and SUPER_ADMIN never receive raw secrets.
 */
export function serializeAdminWorkspaceSafe(doc: IWorkspaceConfig) {
  let decrypted = '';
  try {
    decrypted = decryptSecret(doc.fbPageAccessToken);
  } catch {
    decrypted = '';
  }

  return {
    id: doc._id.toString(),
    name: doc.name,
    fbPageId: doc.fbPageId,
    hasFbPageAccessToken: Boolean(decrypted),
    fbPageAccessTokenPreview: maskSecret(decrypted),
    autoPostEnabled: doc.autoPostEnabled,
    autoCommentReplyEnabled: doc.autoCommentReplyEnabled,
    autoInboxReplyEnabled: doc.autoInboxReplyEnabled,
    updatedAt: doc.updatedAt,
  };
}

export function serializeAdminFailedJob(doc: IPostLog) {
  return {
    id: doc._id.toString(),
    tenantId: doc.tenantId,
    workspaceId: doc.workspaceId,
    postId: doc.postId,
    postType: doc.postType,
    topic: doc.topic,
    status: doc.status,
    errorLogs: doc.errorLogs,
    scheduledTime: doc.scheduledTime,
    updatedAt: doc.updatedAt,
  };
}

export function serializeAuditLogEntry(doc: IAuditLog) {
  return {
    id: doc._id.toString(),
    actorUserId: doc.actorUserId,
    actorRole: doc.actorRole,
    tenantId: doc.tenantId,
    action: doc.action,
    targetType: doc.targetType,
    targetId: doc.targetId,
    metadata: doc.metadata || {},
    createdAt: doc.createdAt,
  };
}

export function serializePlatformUser(user: PlatformUserRecord) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    platformRole: user.platformRole,
  };
}
