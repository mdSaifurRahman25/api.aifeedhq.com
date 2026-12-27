import { ObjectId } from 'mongodb';
import mongoose from 'mongoose';
import { getDb } from '../../config/db.js';
import { AppError } from '../../core/errors.js';
import {
  findPlatformUserByEmail,
  findPlatformUserById,
  normalizePlatformRole,
  PlatformRole,
  PlatformUserRecord,
} from '../../core/userLookup.js';
import { PlanCode } from '../billing/billing.model.js';
import { PostLog } from '../posts/posts.model.js';
import {
  addTenantBonusCredits,
  ensureTenantBillingState,
  grantTenantPromoPlan,
  overrideTenantQuota,
} from '../billing/quota.service.js';
import {
  serializePlan,
  serializeSubscription,
  serializeUsageLedger,
} from '../billing/billing.view.js';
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

export async function listTenantsForAdmin(
  search?: string,
  page = 1,
  limit = 20,
) {
  const filter: Record<string, unknown> = {};
  const q = search?.trim();
  if (q) {
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matchedUsers = await getDb()
      .collection('user')
      .find({
        $or: [
          { email: { $regex: escaped, $options: 'i' } },
          { name: { $regex: escaped, $options: 'i' } },
        ],
      })
      .limit(20)
      .toArray();
    const matchedUserIds = matchedUsers
      .map((u) => (typeof u.id === 'string' && u.id ? u.id : u._id ? String(u._id) : ''))
      .filter(Boolean);

    filter.$or = [
      { name: { $regex: escaped, $options: 'i' } },
      { slug: { $regex: escaped, $options: 'i' } },
      { billingEmail: { $regex: escaped, $options: 'i' } },
      ...(matchedUserIds.length > 0 ? [{ ownerUserId: { $in: matchedUserIds } }] : []),
    ];
  }

  const safePage = Math.max(1, Math.round(page || 1));
  const safeLimit = Math.min(100, Math.max(1, Math.round(limit || 20)));

  const [tenants, totalCount] = await Promise.all([
    Tenant.find(filter)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit),
    Tenant.countDocuments(filter),
  ]);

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

  return {
    tenants: items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / safeLimit)),
    },
  };
}

export async function getTenantDiagnostics(tenantId: string) {
  if (!mongoose.Types.ObjectId.isValid(tenantId)) {
    throw new AppError('Invalid tenant ID', 400, 'VALIDATION_ERROR');
  }

  const tenant = await Tenant.findById(tenantId);
  if (!tenant) {
    throw new AppError('Organization not found', 404, 'NOT_FOUND');
  }

  const [workspaces, failedJobs, memberCount, billingState] = await Promise.all([
    WorkspaceConfig.find({ tenantId }).sort({ createdAt: 1 }),
    PostLog.find({ tenantId, status: 'Failed' })
      .sort({ updatedAt: -1 })
      .limit(25),
    TenantMember.countDocuments({ tenantId, status: 'active' }),
    ensureTenantBillingState(tenantId),
  ]);

  return {
    tenant: serializeAdminTenantSummary(tenant, {
      workspaceCount: workspaces.length,
      memberCount,
      failedJobsCount: failedJobs.length,
    }),
    workspaces: workspaces.map(serializeAdminWorkspaceSafe),
    failedJobs: failedJobs.map(serializeAdminFailedJob),
    billing: {
      plan: serializePlan(billingState.plan),
      subscription: serializeSubscription(billingState.subscription),
      usage: serializeUsageLedger(billingState.ledger),
    },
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

export async function listAuditLogs(limit = 20, page = 1) {
  const safePage = Math.max(1, Math.round(page || 1));
  const safeLimit = Math.min(100, Math.max(1, Math.round(limit || 20)));
  const [logs, totalCount] = await Promise.all([
    AuditLog.find({})
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit),
    AuditLog.countDocuments({}),
  ]);
  return {
    logs: logs.map(serializeAuditLogEntry),
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / safeLimit)),
    },
  };
}

export async function listPlatformUsers(search?: string, page = 1, limit = 20) {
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

  const safePage = Math.max(1, Math.round(page || 1));
  const safeLimit = Math.min(100, Math.max(1, Math.round(limit || 20)));
  const [docs, totalCount] = await Promise.all([
    users
      .find(query)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .toArray(),
    users.countDocuments(query),
  ]);
  return {
    users: docs.map((doc) => {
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
    }),
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / safeLimit)),
    },
  };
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

const GRANTABLE_PROMO_PLANS = new Set<PlanCode>(['free', 'starter', 'growth', 'agency']);

/**
 * Allows both SUPER_ADMIN and PLATFORM_OPERATOR (maintenance/support staff) to add bonus post/reply credits
 * and/or grant a promotional plan (e.g. Growth/Agency for influencers) to any user or organization.
 */
export async function grantTenantCreditsForAdmin(params: {
  tenantId?: string;
  userEmail?: string;
  addPosts?: number;
  addReplies?: number;
  promoPlanCode?: PlanCode;
  promoDurationDays?: number;
  note?: string;
  actorUserId: string;
  actorRole: PlatformRole;
  ip?: string;
}) {
  let tenant = null;
  let resolvedEmail = params.userEmail?.trim().toLowerCase() || '';

  if (params.tenantId?.trim()) {
    const cleanTenantId = params.tenantId.trim();
    if (!mongoose.Types.ObjectId.isValid(cleanTenantId)) {
      throw new AppError('Invalid tenant ID', 400, 'VALIDATION_ERROR');
    }
    tenant = await Tenant.findById(cleanTenantId);
  } else if (resolvedEmail) {
    const targetUser = await findPlatformUserByEmail(resolvedEmail);
    if (targetUser) {
      resolvedEmail = targetUser.email;
      tenant = await Tenant.findOne({ ownerUserId: targetUser.id }).sort({ createdAt: 1 });
      if (!tenant) {
        const membership = await TenantMember.findOne({
          userId: targetUser.id,
          status: 'active',
        }).sort({ createdAt: 1 });
        if (membership) {
          tenant = await Tenant.findById(membership.tenantId);
        }
      }
    }
    if (!tenant) {
      tenant = await Tenant.findOne({ billingEmail: resolvedEmail }).sort({ createdAt: 1 });
    }
  } else {
    throw new AppError(
      'Provide either tenantId or userEmail to target an organization',
      400,
      'VALIDATION_ERROR',
    );
  }

  if (!tenant) {
    throw new AppError(
      'No organization found for the specified tenantId or userEmail',
      404,
      'NOT_FOUND',
    );
  }

  const tenantId = tenant._id.toString();
  const addPosts =
    typeof params.addPosts === 'number' && Number.isFinite(params.addPosts) && params.addPosts > 0
      ? Math.floor(params.addPosts)
      : 0;
  const addReplies =
    typeof params.addReplies === 'number' &&
    Number.isFinite(params.addReplies) &&
    params.addReplies > 0
      ? Math.floor(params.addReplies)
      : 0;

  const hasPromoPlan =
    typeof params.promoPlanCode === 'string' && params.promoPlanCode.trim().length > 0;
  const promoPlanCode = hasPromoPlan
    ? (params.promoPlanCode!.trim().toLowerCase() as PlanCode)
    : undefined;

  if (promoPlanCode && !GRANTABLE_PROMO_PLANS.has(promoPlanCode)) {
    throw new AppError(
      'Invalid promoPlanCode. Choose free, starter, growth, or agency.',
      400,
      'VALIDATION_ERROR',
    );
  }

  if (addPosts <= 0 && addReplies <= 0 && !promoPlanCode) {
    throw new AppError(
      'Provide addPosts, addReplies, and/or promoPlanCode to grant credits',
      400,
      'VALIDATION_ERROR',
    );
  }

  if (params.actorRole === 'PLATFORM_OPERATOR') {
    const isSelfMember =
      tenant.ownerUserId === params.actorUserId ||
      Boolean(
        await TenantMember.exists({
          tenantId,
          userId: params.actorUserId,
          status: 'active',
        }),
      );
    if (isSelfMember) {
      throw new AppError(
        'Moderators cannot grant credits or promo plans to their own organization.',
        403,
        'FORBIDDEN',
      );
    }
    if (addPosts > 500 || addReplies > 1000) {
      throw new AppError(
        'Moderators can grant at most 500 bonus posts and 1,000 bonus replies per action. Contact a Super Admin for larger grants.',
        403,
        'FORBIDDEN',
      );
    }
    if (
      typeof params.promoDurationDays === 'number' &&
      Number.isFinite(params.promoDurationDays) &&
      params.promoDurationDays > 90
    ) {
      throw new AppError(
        'Moderators can grant promo plans for up to 90 days. Contact a Super Admin for longer promos.',
        403,
        'FORBIDDEN',
      );
    }
  }

  if (promoPlanCode) {
    await grantTenantPromoPlan({
      tenantId,
      planCode: promoPlanCode,
      durationDays: params.promoDurationDays,
    });
  }

  if (addPosts > 0 || addReplies > 0) {
    await addTenantBonusCredits({
      tenantId,
      addPosts,
      addReplies,
    });
  }

  const finalState = await ensureTenantBillingState(tenantId);
  const owner = tenant.ownerUserId ? await findPlatformUserById(tenant.ownerUserId) : null;

  await recordAuditLog({
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    tenantId,
    action: 'TENANT_CREDITS_GRANTED',
    targetType: 'UsageLedger',
    targetId: finalState.ledger._id.toString(),
    metadata: {
      tenantName: tenant.name,
      targetEmail: resolvedEmail || owner?.email || tenant.billingEmail || '',
      addPosts,
      addReplies,
      promoPlanCode: promoPlanCode || '',
      promoDurationDays: promoPlanCode ? params.promoDurationDays || 30 : 0,
      note: params.note?.trim().slice(0, 300) || '',
      postLimit: finalState.ledger.postLimit,
      replyLimit: finalState.ledger.replyLimit,
      bonusPostCredits: finalState.ledger.bonusPostCredits,
      bonusReplyCredits: finalState.ledger.bonusReplyCredits,
    },
    ip: params.ip,
  });

  return {
    tenant: {
      id: tenantId,
      name: tenant.name,
      slug: tenant.slug,
      billingEmail: owner?.email || tenant.billingEmail,
    },
    plan: serializePlan(finalState.plan),
    subscription: serializeSubscription(finalState.subscription),
    usage: serializeUsageLedger(finalState.ledger),
  };
}

export async function listRecentCreditGrantsForAdmin(limit = 15, page = 1) {
  const filter = {
    action: { $in: ['TENANT_CREDITS_GRANTED', 'TENANT_QUOTA_OVERRIDE'] },
  };
  const safePage = Math.max(1, Math.round(page || 1));
  const safeLimit = Math.min(100, Math.max(1, Math.round(limit || 15)));
  const [logs, totalCount] = await Promise.all([
    AuditLog.find(filter)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit),
    AuditLog.countDocuments(filter),
  ]);

  return {
    grants: logs.map(serializeAuditLogEntry),
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / safeLimit)),
    },
  };
}
