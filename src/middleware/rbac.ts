import { NextFunction, Request, Response } from 'express';
import { AppError, sendControllerError } from '../core/errors.js';
import { PlatformRole } from '../core/userLookup.js';
import { TenantRole } from '../modules/tenants/tenants.model.js';

/**
 * Restricts a tenant-scoped route to specific `TenantRole`s (`TENANT_ADMIN`, `TENANT_MEMBER`).
 */
export function requireTenantRole(allowedRoles: TenantRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.tenant) {
      sendControllerError(
        res,
        new AppError('Organization context is required', 403, 'FORBIDDEN'),
        'Forbidden',
        403,
      );
      return;
    }

    if (!allowedRoles.includes(req.tenant.role)) {
      sendControllerError(
        res,
        new AppError(
          `Requires organization role: ${allowedRoles.join(' or ')}`,
          403,
          'FORBIDDEN',
        ),
        'Forbidden',
        403,
      );
      return;
    }

    next();
  };
}

/**
 * Restricts an internal platform route to specific `PlatformRole`s (`PLATFORM_OPERATOR`, `SUPER_ADMIN`).
 */
export function requirePlatformRole(allowedRoles: PlatformRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const role = req.auth?.user?.platformRole || 'USER';
    if (!allowedRoles.includes(role)) {
      sendControllerError(
        res,
        new AppError(
          `Requires platform role: ${allowedRoles.join(' or ')}`,
          403,
          'FORBIDDEN',
        ),
        'Forbidden',
        403,
      );
      return;
    }

    next();
  };
}
