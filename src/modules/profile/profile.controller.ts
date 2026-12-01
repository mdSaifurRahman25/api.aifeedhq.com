import { Request, Response } from 'express';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { extractRequestTimeZone } from '../../core/timezone.js';
import {
  getUserProfile,
  UpdateProfileInput,
  updateUserProfile,
} from './profile.service.js';
import { serializeUserProfile } from './profile.view.js';

export async function getProfileHandler(req: Request, res: Response): Promise<void> {
  try {
    const result = await getUserProfile(req.auth!.user, extractRequestTimeZone(req));
    sendApiSuccess(req, res, serializeUserProfile(result));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load profile');
  }
}

export async function updateProfileHandler(req: Request, res: Response): Promise<void> {
  try {
    const result = await updateUserProfile(
      req.auth!.user,
      (req.body || {}) as UpdateProfileInput,
    );
    sendApiSuccess(req, res, serializeUserProfile(result));
  } catch (err) {
    sendControllerError(res, err, 'Failed to update profile');
  }
}
