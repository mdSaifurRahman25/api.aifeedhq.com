import { ObjectId } from 'mongodb';
import mongoose from 'mongoose';
import { getDb } from '../../config/db.js';
import { AppError } from '../../core/errors.js';
import {
  findPlatformUserById,
  normalizePlatformRole,
  PlatformRole,
  PlatformUserRecord,
} from '../../core/userLookup.js';
import { PostLog } from '../posts/posts.model.js';
import { overrideTenantQuota } from '../billing/quota.service.js';
import { serializeUsageLedger } from '../billing/billing.view.js';
import { Tenant, TenantMember, TenantStatus } from '../tenants/tenants.model.js';
import { WorkspaceConfig } from '../workspaces/workspaces.model.js';
import {
  serializeAdminFailedJob,
  serializeAdminTenantSummary,
  serializeAdminWorkspaceSafe,
  serializeAuditLogEntry,
  serializePlatformUser,
} from './admin.view.js';
import { AuditLog } from './auditLog.model.js';

export async function recordAuditLog(params: {
  actorUserId: string;
  actorRole: PlatformRole;
  tenantId?: string;
  action: string;
  targetType: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  ip?: string;
}): Promise<void> {
  await AuditLog.create({
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    tenantId: params.tenantId || '',
    action: params.action,
    targetType: params.targetType,
    targetId: params.targetId || '',
    metadata: params.metadata || {},
    ip: params.ip || '',
  });
}

export async function listTenantsForAdmin(search?: string) {
  const filter: Record<string, unknown> = {};
  const q = search?.trim();
  if (q) {
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = [
      { name: { $regex: escaped, $options: 'i' } },
      { slug: { $regex: escaped, $options: 'i' } },
      { billingEmail: { $regex: escaped, $options: 'i' } },
    ];
  }

  const tenants = await Tenant.find(filter).sort({ createdAt: -1 }).limit(50);

  const items = await Promise.all(
    tenants.map(async (tenant) => {
      const tenantId = tenant._id.toString();
      const [workspaceCount, memberCount, failedJobsCount] = await Promise.all([
        WorkspaceConfig.countDocuments({ tenantId }),
        TenantMember.countDocuments({ tenantId, status: 'active' }),
        PostLog.countDocuments({ tenantId, status: 'Failed' }),
      ]);

      return serializeAdminTenantSummary(tenant, {
        workspaceCount,
        memberCount,
        failedJobsCount,
      });
    }),
  );

  return items;
}

export async function getTenantDiagnostics(tenantId: string) {
  if (!mongoose.Types.ObjectId.isValid(tenantId)) {
    throw new AppError('Invalid tenant ID', 400, 'VALIDATION_ERROR');
  }

  const tenant = await Tenant.findById(tenantId);
  if (!tenant) {
    throw new AppError('Organization not found', 404, 'NOT_FOUND');
  }

  const [workspaces, failedJobs, memberCount] = await Promise.all([
    WorkspaceConfig.find({ tenantId }).sort({ createdAt: 1 }),
    PostLog.find({ tenantId, status: 'Failed' })
      .sort({ updatedAt: -1 })
      .limit(25),
    TenantMember.countDocuments({ tenantId, status: 'active' }),
  ]);

  return {
    tenant: serializeAdminTenantSummary(tenant, {
      workspaceCount: workspaces.length,
      memberCount,
      failedJobsCount: failedJobs.length,
    }),
    workspaces: workspaces.map(serializeAdminWorkspaceSafe),
    failedJobs: failedJobs.map(serializeAdminFailedJob),
  };
}

export async function retryFailedPostLog(params: {
  postLogId: string;
  actorUserId: string;
  actorRole: PlatformRole;
  ip?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.postLogId)) {
    throw new AppError('Invalid post log ID', 400, 'VALIDATION_ERROR');
  }

  const job = await PostLog.findById(params.postLogId);
  if (!job) {
    throw new AppError('Post job not found', 404, 'NOT_FOUND');
  }
  if (job.status !== 'Failed') {
    throw new AppError(
      `Only Failed jobs can be retried (current status: ${job.status})`,
      400,
      'VALIDATION_ERROR',
    );
  }

  job.status = 'Pending';
  job.errorLogs = '';
  await job.save();

  await recordAuditLog({
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    tenantId: job.tenantId,
    action: 'POST_JOB_RETRY',
    targetType: 'PostLog',
    targetId: job._id.toString(),
    metadata: { postId: job.postId, workspaceId: job.workspaceId },
    ip: params.ip,
  });

  return serializeAdminFailedJob(job);
}

export async function updateTenantStatus(params: {
  tenantId: string;
  status: TenantStatus;
  reason?: string;
  actorUserId: string;
  actorRole: PlatformRole;
  ip?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.tenantId)) {
    throw new AppError('Invalid tenant ID', 400, 'VALIDATION_ERROR');
  }
  if (params.status !== 'active' && params.status !== 'suspended') {
    throw new AppError(
      'Status must be "active" or "suspended"',
      400,
      'VALIDATION_ERROR',
    );
  }

  const tenant = await Tenant.findByIdAndUpdate(
    params.tenantId,
    { $set: { status: params.status } },
    { returnDocument: 'after' },
  );
  if (!tenant) {
    throw new AppError('Organization not found', 404, 'NOT_FOUND');
  }

  await recordAuditLog({
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    tenantId: tenant._id.toString(),
    action:
      params.status === 'suspended' ? 'TENANT_SUSPENDED' : 'TENANT_ACTIVATED',
    targetType: 'Tenant',
    targetId: tenant._id.toString(),
    metadata: { reason: params.reason?.trim() || '' },
    ip: params.ip,
  });

  const [workspaceCount, memberCount, failedJobsCount] = await Promise.all([
    WorkspaceConfig.countDocuments({ tenantId: params.tenantId }),
    TenantMember.countDocuments({ tenantId: params.tenantId, status: 'active' }),
    PostLog.countDocuments({ tenantId: params.tenantId, status: 'Failed' }),
  ]);

  return serializeAdminTenantSummary(tenant, {
    workspaceCount,
    memberCount,
    failedJobsCount,
  });
}

export async function listAuditLogs(limit = 50) {
  const logs = await AuditLog.find({})
    .sort({ createdAt: -1 })
    .limit(Math.min(100, Math.max(1, limit)));
  return logs.map(serializeAuditLogEntry);
}

export async function listPlatformUsers(search?: string) {
  const users = getDb().collection('user');
  const query: Record<string, unknown> = {};
  const q = search?.trim();
  if (q) {
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.$or = [
      { email: { $regex: escaped, $options: 'i' } },
      { name: { $regex: escaped, $options: 'i' } },
    ];
  }

  const docs = await users.find(query).sort({ createdAt: -1 }).limit(50).toArray();
  return docs.map((doc) => {
    const record: PlatformUserRecord = {
      id:
        typeof doc.id === 'string' && doc.id
          ? doc.id
          : doc._id
            ? String(doc._id)
            : '',
      email: typeof doc.email === 'string' ? doc.email.toLowerCase() : '',
      name: typeof doc.name === 'string' ? doc.name : '',
      emailVerified: Boolean(doc.emailVerified),
      platformRole: normalizePlatformRole(doc.platformRole),
    };
    return serializePlatformUser(record);
  });
}

export async function updateUserPlatformRole(params: {
  targetUserId: string;
  platformRole: PlatformRole;
  actorUserId: string;
  actorRole: PlatformRole;
  ip?: string;
}) {
  if (
    params.platformRole !== 'USER' &&
    params.platformRole !== 'PLATFORM_OPERATOR' &&
    params.platformRole !== 'SUPER_ADMIN'
  ) {
    throw new AppError('Invalid platformRole', 400, 'VALIDATION_ERROR');
  }
  if (params.targetUserId === params.actorUserId && params.platformRole !== 'SUPER_ADMIN') {
    throw new AppError(
      'You cannot demote your own SUPER_ADMIN account',
      400,
      'VALIDATION_ERROR',
    );
  }

  const target = await findPlatformUserById(params.targetUserId);
  if (!target) {
    throw new AppError('User not found', 404, 'NOT_FOUND');
  }

  const users = getDb().collection('user');
  const orConditions: Array<Record<string, unknown>> = [{ id: params.targetUserId }];
  if (ObjectId.isValid(params.targetUserId)) {
    orConditions.push({ _id: new ObjectId(params.targetUserId) });
  } else {
    orConditions.push({ _id: params.targetUserId });
  }

  await users.updateOne(
    { $or: orConditions },
    { $set: { platformRole: params.platformRole } },
  );

  await recordAuditLog({
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    action: 'PLATFORM_ROLE_UPDATED',
    targetType: 'User',
    targetId: target.id,
    metadata: {
      previousRole: target.platformRole,
      newRole: params.platformRole,
      email: target.email,
    },
    ip: params.ip,
  });

  return serializePlatformUser({
    ...target,
    platformRole: params.platformRole,
  });
}

export async function overrideTenantQuotaForAdmin(params: {
  tenantId: string;
  postLimit?: number;
  replyLimit?: number;
  actorUserId: string;
  actorRole: PlatformRole;
  ip?: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(params.tenantId)) {
    throw new AppError('Invalid tenant ID', 400, 'VALIDATION_ERROR');
  }
  const tenant = await Tenant.findById(params.tenantId);
  if (!tenant) {
    throw new AppError('Organization not found', 404, 'NOT_FOUND');
  }

  const updatedLedger = await overrideTenantQuota({
    tenantId: params.tenantId,
    postLimit: params.postLimit,
    replyLimit: params.replyLimit,
  });

  await recordAuditLog({
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    tenantId: params.tenantId,
    action: 'TENANT_QUOTA_OVERRIDE',
    targetType: 'UsageLedger',
    targetId: updatedLedger._id.toString(),
    metadata: {
      postLimit: updatedLedger.postLimit,
      replyLimit: updatedLedger.replyLimit,
      periodKey: updatedLedger.periodKey,
    },
    ip: params.ip,
  });

  return serializeUsageLedger(updatedLedger);
}
