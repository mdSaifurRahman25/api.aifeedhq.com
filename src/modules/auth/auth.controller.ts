import { Request, Response } from 'express';
import { isGoogleOAuthConfigured } from '../../core/auth.js';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { listUserTenants } from '../tenants/tenants.service.js';
import { serializeCurrentUser } from './auth.view.js';

/**
 * Returns public sign-in provider availability (e.g. whether Google OAuth keys are set).
 */
export function getAuthProvidersHandler(req: Request, res: Response): void {
  sendApiSuccess(req, res, {
    google: isGoogleOAuthConfigured,
  });
}

/**
 * Returns the authenticated user's profile, `platformRole`, and active tenant memberships.
 */
export async function getMeHandler(req: Request, res: Response): Promise<void> {
  try {
    const tenants = await listUserTenants({
      userId: req.auth!.user.id,
      email: req.auth!.user.email,
      name: req.auth!.user.name,
    });
    sendApiSuccess(req, res, serializeCurrentUser(req.auth!, tenants));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load profile');
  }
}
