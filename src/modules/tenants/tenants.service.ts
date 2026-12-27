import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { AppError } from '../../core/errors.js';
import {
  findPlatformUserByEmail,
  findPlatformUserById,
} from '../../core/userLookup.js';
import { MessengerConversation } from '../interactions/conversation.model.js';
import { InteractionLog } from '../interactions/interactions.model.js';
import { PostLog } from '../posts/posts.model.js';
import { WorkspaceConfig } from '../workspaces/workspaces.model.js';
import {
  ITenant,
  ITenantMember,
  Tenant,
  TenantCurrency,
  TenantMember,
  TenantRole,
} from './tenants.model.js';

export interface TenantMembershipSummary {
  tenant: ITenant;
  role: TenantRole;
  status: 'active' | 'invited';
}

export interface ResolvedTenantContext {
  id: string;
  name: string;
  slug: string;
  status: 'active' | 'suspended';
  role: TenantRole;
}

function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return base || 'workspace';
}

async function generateUniqueSlug(name: string): Promise<string> {
  const base = slugify(name);
  const exists = await Tenant.exists({ slug: base });
  if (!exists) return base;
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Activates any pending email invitations matching the authenticated user's email.
 */
export async function activatePendingEmailInvites(
  userId: string,
  email?: string,
  emailVerified?: boolean,
): Promise<void> {
  if (emailVerified !== true) return;
  const cleanEmail = email?.trim().toLowerCase();
  if (!cleanEmail) return;

  const pendingInvites = await TenantMember.find({
    email: cleanEmail,
    status: 'invited',
  });

  for (const invite of pendingInvites) {
    const existingActive = await TenantMember.findOne({
      tenantId: invite.tenantId,
      userId,
    });
    if (existingActive) {
      await TenantMember.deleteOne({ _id: invite._id });
      continue;
    }
    invite.userId = userId;
    invite.status = 'active';
    await invite.save();
  }
}

/**
 * Backfills `tenantId` onto any legacy records owned by `userId`.
 */
export async function backfillUserRecordsToTenant(
  userId: string,
  tenantId: string,
): Promise<void> {
  const missingTenantQuery = {
    userId,
    $or: [{ tenantId: { $exists: false } }, { tenantId: '' }],
  };

  await Promise.all([
    WorkspaceConfig.updateMany(missingTenantQuery, { $set: { tenantId } }),
    PostLog.updateMany(missingTenantQuery, { $set: { tenantId } }),
    InteractionLog.updateMany(missingTenantQuery, { $set: { tenantId } }),
    MessengerConversation.updateMany(missingTenantQuery, { $set: { tenantId } }),
  ]);
}

/**
 * Ensures the user belongs to at least one active Tenant (auto-creating a personal Tenant if needed).
 */
export async function ensurePrimaryTenantForUser(params: {
  userId: string;
  email?: string;
  name?: string;
  emailVerified?: boolean;
}): Promise<TenantMembershipSummary> {
  await activatePendingEmailInvites(params.userId, params.email, params.emailVerified);

  const memberships = await TenantMember.find({
    userId: params.userId,
    status: 'active',
  }).sort({ createdAt: 1 });

  for (const membership of memberships) {
    if (!mongoose.Types.ObjectId.isValid(membership.tenantId)) continue;
    const tenant = await Tenant.findById(membership.tenantId);
    if (tenant) {
      await backfillUserRecordsToTenant(params.userId, tenant._id.toString());
      return {
        tenant,
        role: membership.role,
        status: membership.status,
      };
    }
  }

  const label = params.name?.trim()
    ? `${params.name.trim()}'s Organization`
    : 'Personal Organization';
  const slug = await generateUniqueSlug(label);

  const createdTenant = await Tenant.create({
    name: label,
    slug,
    status: 'active',
    ownerUserId: params.userId,
    billingEmail: params.email?.trim().toLowerCase() || '',
    preferredCurrency: 'BDT',
  });

  const tenantId = createdTenant._id.toString();
  await TenantMember.create({
    tenantId,
    userId: params.userId,
    email: params.email?.trim().toLowerCase() || '',
    role: 'TENANT_ADMIN',
    status: 'active',
    invitedBy: params.userId,
  });

  await backfillUserRecordsToTenant(params.userId, tenantId);

  return {
    tenant: createdTenant,
    role: 'TENANT_ADMIN',
    status: 'active',
  };
}

/**
 * Startup migration helper: creates personal Tenants and backfills `tenantId` for legacy users.
 */
export async function backfillLegacyTenantRecords(): Promise<void> {
  const missingFilter = { $or: [{ tenantId: { $exists: false } }, { tenantId: '' }] };
  const [wsUsers, postUsers, intUsers, convUsers] = await Promise.all([
    WorkspaceConfig.distinct('userId', missingFilter),
    PostLog.distinct('userId', missingFilter),
    InteractionLog.distinct('userId', missingFilter),
    MessengerConversation.distinct('userId', missingFilter),
  ]);

  const userIds = Array.from(
    new Set([...wsUsers, ...postUsers, ...intUsers, ...convUsers].filter(Boolean)),
  );

  for (const userId of userIds) {
    const userRecord = await findPlatformUserById(String(userId));
    await ensurePrimaryTenantForUser({
      userId: String(userId),
      email: userRecord?.email,
      name: userRecord?.name,
    });
  }
}

export async function listUserTenants(params: {
  userId: string;
  email?: string;
  name?: string;
  emailVerified?: boolean;
}): Promise<TenantMembershipSummary[]> {
  await ensurePrimaryTenantForUser(params);

  const memberships = await TenantMember.find({
    userId: params.userId,
    status: 'active',
  }).sort({ createdAt: 1 });

  const results: TenantMembershipSummary[] = [];
  for (const membership of memberships) {
    if (!mongoose.Types.ObjectId.isValid(membership.tenantId)) continue;
    const tenant = await Tenant.findById(membership.tenantId);
    if (!tenant) continue;
    results.push({
      tenant,
      role: membership.role,
      status: membership.status,
    });
  }

  return results;
}

export async function createTenant(params: {
  userId: string;
  email?: string;
  name: string;
  preferredCurrency?: TenantCurrency;
}): Promise<TenantMembershipSummary> {
  const cleanName = params.name.trim();
  if (!cleanName) {
    throw new AppError('Organization name is required', 400, 'VALIDATION_ERROR');
  }

  const caller = await findPlatformUserById(params.userId);
  if (caller?.platformRole !== 'SUPER_ADMIN') {
    const ownedCount = await Tenant.countDocuments({ ownerUserId: params.userId });
    if (ownedCount >= 20) {
      throw new AppError(
        'Maximum organization limit (20) reached for this account.',
        403,
        'QUOTA_EXCEEDED',
      );
    }
  }

  const slug = await generateUniqueSlug(cleanName);
  const tenant = await Tenant.create({
    name: cleanName,
    slug,
    status: 'active',
    ownerUserId: params.userId,
    billingEmail: params.email?.trim().toLowerCase() || '',
    preferredCurrency: params.preferredCurrency === 'USD' ? 'USD' : 'BDT',
  });

  await TenantMember.create({
    tenantId: tenant._id.toString(),
    userId: params.userId,
    email: params.email?.trim().toLowerCase() || '',
    role: 'TENANT_ADMIN',
    status: 'active',
    invitedBy: params.userId,
  });

  return {
    tenant,
    role: 'TENANT_ADMIN',
    status: 'active',
  };
}

/**
 * Resolves and verifies active tenant context for `req.tenant`.
 * Enforces membership and blocks suspended tenants with `403 FORBIDDEN`.
 */
export async function resolveTenantContextForUser(params: {
  userId: string;
  email?: string;
  name?: string;
  emailVerified?: boolean;
  requestedTenantId?: string;
}): Promise<ResolvedTenantContext> {
  await activatePendingEmailInvites(params.userId, params.email, params.emailVerified);

  const requestedId = params.requestedTenantId?.trim();
  if (requestedId) {
    if (!mongoose.Types.ObjectId.isValid(requestedId)) {
      throw new AppError('Invalid tenant ID', 400, 'VALIDATION_ERROR');
    }

    const membership = await TenantMember.findOne({
      tenantId: requestedId,
      userId: params.userId,
      status: 'active',
    });

    if (!membership) {
      throw new AppError(
        'You do not have access to the requested organization.',
        403,
        'FORBIDDEN',
      );
    }

    const tenant = await Tenant.findById(requestedId);
    if (!tenant) {
      throw new AppError('Organization not found', 404, 'NOT_FOUND');
    }
    if (tenant.status === 'suspended') {
      throw new AppError(
        'This organization is suspended. Contact platform support.',
        403,
        'FORBIDDEN',
      );
    }

    return {
      id: tenant._id.toString(),
      name: tenant.name,
      slug: tenant.slug,
      status: tenant.status,
      role: membership.role,
    };
  }

  const primary = await ensurePrimaryTenantForUser({
    userId: params.userId,
    email: params.email,
    name: params.name,
  });

  if (primary.tenant.status === 'suspended') {
    throw new AppError(
      'This organization is suspended. Contact platform support.',
      403,
      'FORBIDDEN',
    );
  }

  return {
    id: primary.tenant._id.toString(),
    name: primary.tenant.name,
    slug: primary.tenant.slug,
    status: primary.tenant.status,
    role: primary.role,
  };
}

export async function assertTenantAdminForId(
  tenantId: string,
  userId: string,
): Promise<ITenant> {
  if (!mongoose.Types.ObjectId.isValid(tenantId)) {
    throw new AppError('Invalid tenant ID', 400, 'VALIDATION_ERROR');
  }

  const membership = await TenantMember.findOne({
    tenantId,
    userId,
    status: 'active',
  });

  if (!membership) {
    throw new AppError('You do not belong to this organization', 403, 'FORBIDDEN');
  }
  if (membership.role !== 'TENANT_ADMIN') {
    throw new AppError(
      'Only TENANT_ADMIN can manage organization members',
      403,
      'FORBIDDEN',
    );
  }

  const tenant = await Tenant.findById(tenantId);
  if (!tenant) {
    throw new AppError('Organization not found', 404, 'NOT_FOUND');
  }
  if (tenant.status === 'suspended') {
    throw new AppError('This organization is suspended', 403, 'FORBIDDEN');
  }
  return tenant;
}

export interface EnrichedTenantMember {
  id: string;
  tenantId: string;
  userId: string;
  email: string;
  name: string;
  role: TenantRole;
  status: 'active' | 'invited';
  createdAt: Date;
}

export async function listTenantMembers(
  tenantId: string,
  actorUserId: string,
): Promise<EnrichedTenantMember[]> {
  await assertTenantAdminForId(tenantId, actorUserId);

  const members = await TenantMember.find({ tenantId }).sort({ createdAt: 1 });
  const enriched: EnrichedTenantMember[] = [];

  for (const member of members) {
    const user = member.userId ? await findPlatformUserById(member.userId) : null;
    enriched.push({
      id: member._id.toString(),
      tenantId: member.tenantId,
      userId: member.userId,
      email: user?.email || member.email,
      name: user?.name || '',
      role: member.role,
      status: member.status,
      createdAt: member.createdAt,
    });
  }

  return enriched;
}

export async function inviteTenantMember(params: {
  tenantId: string;
  actorUserId: string;
  email: string;
  role?: TenantRole;
}): Promise<EnrichedTenantMember> {
  await assertTenantAdminForId(params.tenantId, params.actorUserId);

  const cleanEmail = params.email.trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes('@')) {
    throw new AppError('Valid member email is required', 400, 'VALIDATION_ERROR');
  }

  const role: TenantRole =
    params.role === 'TENANT_ADMIN' ? 'TENANT_ADMIN' : 'TENANT_MEMBER';

  const existingByEmail = await TenantMember.findOne({
    tenantId: params.tenantId,
    email: cleanEmail,
  });
  if (existingByEmail) {
    throw new AppError(
      `${cleanEmail} is already a member or invited to this organization`,
      409,
      'CONFLICT',
    );
  }

  const existingUser = await findPlatformUserByEmail(cleanEmail);
  if (existingUser) {
    const existingByUser = await TenantMember.findOne({
      tenantId: params.tenantId,
      userId: existingUser.id,
    });
    if (existingByUser) {
      throw new AppError(
        `${cleanEmail} is already a member of this organization`,
        409,
        'CONFLICT',
      );
    }

    const created = await TenantMember.create({
      tenantId: params.tenantId,
      userId: existingUser.id,
      email: existingUser.email,
      role,
      status: 'active',
      invitedBy: params.actorUserId,
    });

    return {
      id: created._id.toString(),
      tenantId: created.tenantId,
      userId: created.userId,
      email: existingUser.email,
      name: existingUser.name,
      role: created.role,
      status: created.status,
      createdAt: created.createdAt,
    };
  }

  const invited = await TenantMember.create({
    tenantId: params.tenantId,
    userId: '',
    email: cleanEmail,
    role,
    status: 'invited',
    invitedBy: params.actorUserId,
  });

  return {
    id: invited._id.toString(),
    tenantId: invited.tenantId,
    userId: '',
    email: cleanEmail,
    name: '',
    role: invited.role,
    status: invited.status,
    createdAt: invited.createdAt,
  };
}

export async function updateTenantMemberRole(params: {
  tenantId: string;
  memberId: string;
  actorUserId: string;
  role: TenantRole;
}): Promise<ITenantMember> {
  await assertTenantAdminForId(params.tenantId, params.actorUserId);

  if (!mongoose.Types.ObjectId.isValid(params.memberId)) {
    throw new AppError('Invalid member ID', 400, 'VALIDATION_ERROR');
  }
  if (params.role !== 'TENANT_ADMIN' && params.role !== 'TENANT_MEMBER') {
    throw new AppError('Invalid tenant role', 400, 'VALIDATION_ERROR');
  }

  const target = await TenantMember.findOne({
    _id: params.memberId,
    tenantId: params.tenantId,
  });
  if (!target) {
    throw new AppError('Member not found', 404, 'NOT_FOUND');
  }

  if (target.role === 'TENANT_ADMIN' && params.role === 'TENANT_MEMBER') {
    const adminCount = await TenantMember.countDocuments({
      tenantId: params.tenantId,
      role: 'TENANT_ADMIN',
      status: 'active',
    });
    if (adminCount <= 1 && target.status === 'active') {
      throw new AppError(
        'Cannot demote the last active TENANT_ADMIN in the organization',
        400,
        'VALIDATION_ERROR',
      );
    }
  }

  target.role = params.role;
  await target.save();
  return target;
}

export async function removeTenantMember(params: {
  tenantId: string;
  memberId: string;
  actorUserId: string;
}): Promise<void> {
  await assertTenantAdminForId(params.tenantId, params.actorUserId);

  if (!mongoose.Types.ObjectId.isValid(params.memberId)) {
    throw new AppError('Invalid member ID', 400, 'VALIDATION_ERROR');
  }

  const target = await TenantMember.findOne({
    _id: params.memberId,
    tenantId: params.tenantId,
  });
  if (!target) {
    throw new AppError('Member not found', 404, 'NOT_FOUND');
  }

  if (target.role === 'TENANT_ADMIN' && target.status === 'active') {
    const adminCount = await TenantMember.countDocuments({
      tenantId: params.tenantId,
      role: 'TENANT_ADMIN',
      status: 'active',
    });
    if (adminCount <= 1) {
      throw new AppError(
        'Cannot remove the last active TENANT_ADMIN in the organization',
        400,
        'VALIDATION_ERROR',
      );
    }
  }

  await TenantMember.deleteOne({ _id: target._id });
}
