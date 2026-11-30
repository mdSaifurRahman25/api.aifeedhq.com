import { Request, Response } from 'express';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { TenantCurrency, TenantRole } from './tenants.model.js';
import {
  createTenant,
  inviteTenantMember,
  listTenantMembers,
  listUserTenants,
  removeTenantMember,
  updateTenantMemberRole,
} from './tenants.service.js';
import {
  serializeTenantList,
  serializeTenantMember,
  serializeTenantMembers,
  serializeTenantMembership,
} from './tenants.view.js';

export async function listTenantsHandler(req: Request, res: Response): Promise<void> {
  try {
    const items = await listUserTenants({
      userId: req.auth!.user.id,
      email: req.auth!.user.email,
      name: req.auth!.user.name,
    });
    sendApiSuccess(req, res, serializeTenantList(items));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load organizations');
  }
}

export async function createTenantHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      name?: string;
      preferredCurrency?: TenantCurrency;
    };
    const created = await createTenant({
      userId: req.auth!.user.id,
      email: req.auth!.user.email,
      name: body.name || '',
      preferredCurrency: body.preferredCurrency,
    });
    sendApiSuccess(req, res, { tenant: serializeTenantMembership(created) }, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to create organization');
  }
}

export async function listTenantMembersHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const tenantId = String(req.params.tenantId || '');
    const members = await listTenantMembers(tenantId, req.auth!.user.id);
    sendApiSuccess(req, res, serializeTenantMembers(members));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load organization members');
  }
}

export async function inviteTenantMemberHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const tenantId = String(req.params.tenantId || '');
    const body = (req.body || {}) as { email?: string; role?: TenantRole };
    const member = await inviteTenantMember({
      tenantId,
      actorUserId: req.auth!.user.id,
      email: body.email || '',
      role: body.role,
    });
    sendApiSuccess(req, res, { member: serializeTenantMember(member) }, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to invite organization member');
  }
}

export async function updateTenantMemberRoleHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const tenantId = String(req.params.tenantId || '');
    const memberId = String(req.params.memberId || '');
    const body = (req.body || {}) as { role?: TenantRole };
    const updated = await updateTenantMemberRole({
      tenantId,
      memberId,
      actorUserId: req.auth!.user.id,
      role: body.role as TenantRole,
    });
    sendApiSuccess(req, res, {
      member: {
        id: updated._id.toString(),
        tenantId: updated.tenantId,
        userId: updated.userId,
        email: updated.email,
        role: updated.role,
        status: updated.status,
      },
    });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update member role');
  }
}

export async function removeTenantMemberHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const tenantId = String(req.params.tenantId || '');
    const memberId = String(req.params.memberId || '');
    await removeTenantMember({
      tenantId,
      memberId,
      actorUserId: req.auth!.user.id,
    });
    sendApiSuccess(req, res, { deleted: true, id: memberId });
  } catch (err) {
    sendControllerError(res, err, 'Failed to remove organization member');
  }
}
