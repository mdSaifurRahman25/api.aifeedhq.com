import { Request, Response } from 'express';
import { isGoogleOAuthConfigured } from '../../core/auth.js';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { extractRequestTimeZone, normalizeTimeZone } from '../../core/timezone.js';
import { ensureUserProfile } from '../profile/profile.service.js';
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
    const detectedTz = extractRequestTimeZone(req);
    const [tenants, profile] = await Promise.all([
      listUserTenants({
        userId: req.auth!.user.id,
        email: req.auth!.user.email,
        name: req.auth!.user.name,
      }),
      ensureUserProfile(req.auth!.user.id, detectedTz),
    ]);
    const effectiveTz = normalizeTimeZone(profile.timezone || detectedTz, 'UTC');
    sendApiSuccess(req, res, serializeCurrentUser(req.auth!, tenants, effectiveTz));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load profile');
  }
}
