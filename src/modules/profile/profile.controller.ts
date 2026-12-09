import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { extractRequestTimeZone } from '../../core/timezone.js';
import {
  getUserProfile,
  TalkingCharacterPose,
  UpdateProfileInput,
  updateUserProfile,
  uploadTalkingCharacterPose,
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

export async function uploadProfileCharacterPoseHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as { pose?: TalkingCharacterPose; dataUrl?: string };
    if (!body.pose || !body.dataUrl?.trim()) {
      throw new AppError('pose (closed|half|open) and dataUrl are required', 400, 'VALIDATION_ERROR');
    }
    const result = await uploadTalkingCharacterPose(req.auth!.user, {
      pose: body.pose,
      dataUrl: body.dataUrl,
    });
    sendApiSuccess(req, res, serializeUserProfile(result), 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to upload presenter character pose');
  }
}
