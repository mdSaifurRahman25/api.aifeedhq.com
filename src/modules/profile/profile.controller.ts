import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { extractRequestTimeZone } from '../../core/timezone.js';
import {
  getTalkingCharacterPoseBinary,
  getUserAvatarBinary,
  getUserProfile,
  TalkingCharacterPose,
  UpdateProfileInput,
  updateUserProfile,
  uploadTalkingCharacterPose,
  uploadUserAvatar,
} from './profile.service.js';
import { serializeUserProfile } from './profile.view.js';

function extractRequestOrigin(req: Request): string | undefined {
  const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  if (!host) return undefined;
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  return `${proto}://${host}`;
}

export async function getProfileHandler(req: Request, res: Response): Promise<void> {
  try {
    const result = await getUserProfile(
      req.auth!.user,
      extractRequestTimeZone(req),
      extractRequestOrigin(req),
    );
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
      originHint: extractRequestOrigin(req),
    });
    sendApiSuccess(req, res, serializeUserProfile(result), 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to upload presenter character pose');
  }
}

export async function serveProfileCharacterPoseHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const poseParam = (Array.isArray(req.params.pose) ? req.params.pose[0] : req.params.pose || '').toLowerCase() as TalkingCharacterPose;
    const userIdParam = Array.isArray(req.params.userId)
      ? req.params.userId[0]
      : req.params.userId || '';
    const { buffer, contentType } = await getTalkingCharacterPoseBinary({
      userId: userIdParam,
      pose: poseParam,
    });
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader(
      'Cache-Control',
      req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache',
    );
    res.status(200).send(buffer);
  } catch (err) {
    sendControllerError(res, err, 'Presenter pose photo not found');
  }
}

export async function uploadProfileAvatarHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as { dataUrl?: string };
    if (!body.dataUrl?.trim()) {
      throw new AppError('dataUrl is required', 400, 'VALIDATION_ERROR');
    }
    const result = await uploadUserAvatar(req.auth!.user, {
      dataUrl: body.dataUrl,
      originHint: extractRequestOrigin(req),
    });
    sendApiSuccess(req, res, serializeUserProfile(result), 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to upload profile photo');
  }
}

export async function serveProfileAvatarHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const userIdParam = Array.isArray(req.params.userId)
      ? req.params.userId[0]
      : req.params.userId || '';
    const { buffer, contentType } = await getUserAvatarBinary(userIdParam);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader(
      'Cache-Control',
      req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache',
    );
    res.status(200).send(buffer);
  } catch (err) {
    sendControllerError(res, err, 'Profile avatar not found');
  }
}
