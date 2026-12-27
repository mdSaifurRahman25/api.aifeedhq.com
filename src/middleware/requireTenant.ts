import { NextFunction, Request, Response } from 'express';
import { AppError, sendControllerError } from '../core/errors.js';
import { resolveTenantContextForUser } from '../modules/tenants/tenants.service.js';

/**
 * Resolves and verifies the active organization (`X-Tenant-Id` or primary tenant),
 * enforces membership & active status, and attaches `req.tenant`.
 */
export async function requireTenantContext(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!req.auth?.user?.id) {
      throw new AppError('Unauthorized', 401, 'UNAUTHORIZED');
    }

    const headerTenantId = req.header('x-tenant-id');
    const tenant = await resolveTenantContextForUser({
      userId: req.auth.user.id,
      email: req.auth.user.email,
      name: req.auth.user.name,
      emailVerified: req.auth.user.emailVerified,
      requestedTenantId: headerTenantId,
    });

    req.tenant = tenant;
    next();
  } catch (err) {
    sendControllerError(res, err, 'Failed to resolve organization context', 403);
  }
}
