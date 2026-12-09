import { AppError } from '../../core/errors.js';
import { isSmtpConfigured } from '../../core/mailer.js';
import { isValidIanaTimeZone, normalizeTimeZone } from '../../core/timezone.js';
import {
  findPlatformUserById,
  updatePlatformUserName,
} from '../../core/userLookup.js';
import { AuthenticatedUser } from '../../middleware/requireAuth.js';
import { saveUploadedStudioMedia } from '../content/content.service.js';
import { ISocialLinks, IUserProfile, UserProfile } from './profile.model.js';

export type TalkingCharacterPose = 'closed' | 'half' | 'open';

export interface UpdateProfileInput {
  name?: string;
  phone?: string;
  bio?: string;
  avatarUrl?: string;
  timezone?: string;
  socialLinks?: ISocialLinks;
  clearTalkingCharacter?: boolean;
}

function sanitizeString(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined;
  return val.trim().slice(0, maxLen);
}

const SOCIAL_KEYS: Array<keyof ISocialLinks> = [
  'facebook',
  'instagram',
  'linkedin',
  'pinterest',
  'x',
  'tiktok',
  'youtube',
  'website',
];

export async function ensureUserProfile(
  userId: string,
  detectedTimeZone?: string,
): Promise<IUserProfile> {
  const validDetected =
    detectedTimeZone && isValidIanaTimeZone(detectedTimeZone)
      ? detectedTimeZone.trim()
      : '';

  const profile = await UserProfile.findOneAndUpdate(
    { userId },
    { $setOnInsert: { userId, timezone: validDetected } },
    { upsert: true, returnDocument: 'after' },
  );

  if (!profile.timezone && validDetected) {
    profile.timezone = validDetected;
    await profile.save();
  }

  return profile;
}

export async function getUserProfile(
  authUser: AuthenticatedUser,
  detectedTimeZone?: string,
): Promise<{
  user: AuthenticatedUser;
  profile: IUserProfile;
  smtpConfigured: boolean;
}> {
  const [freshUser, profile] = await Promise.all([
    findPlatformUserById(authUser.id),
    ensureUserProfile(authUser.id, detectedTimeZone),
  ]);

  return {
    user: freshUser
      ? {
          id: freshUser.id,
          email: freshUser.email,
          name: freshUser.name,
          emailVerified: freshUser.emailVerified,
          platformRole: freshUser.platformRole,
        }
      : authUser,
    profile,
    smtpConfigured: isSmtpConfigured(),
  };
}

export async function updateUserProfile(
  authUser: AuthenticatedUser,
  input: UpdateProfileInput,
) {
  const cleanName = sanitizeString(input.name, 100);
  if (cleanName) {
    await updatePlatformUserName(authUser.id, cleanName);
  }

  const updateFields: Record<string, unknown> = {};
  const phone = sanitizeString(input.phone, 40);
  if (phone !== undefined) updateFields.phone = phone;

  const bio = sanitizeString(input.bio, 500);
  if (bio !== undefined) updateFields.bio = bio;

  const avatarUrl = sanitizeString(input.avatarUrl, 500);
  if (avatarUrl !== undefined) updateFields.avatarUrl = avatarUrl;

  const timezone = sanitizeString(input.timezone, 64);
  if (timezone !== undefined && timezone) {
    if (!isValidIanaTimeZone(timezone)) {
      throw new AppError(
        'Invalid IANA timezone (e.g. Asia/Dhaka, America/New_York, Europe/London)',
        400,
        'VALIDATION_ERROR',
      );
    }
    updateFields.timezone = normalizeTimeZone(timezone, 'UTC');
  }

  if (input.socialLinks && typeof input.socialLinks === 'object') {
    for (const key of SOCIAL_KEYS) {
      const cleaned = sanitizeString(input.socialLinks[key], 300);
      if (cleaned !== undefined) {
        updateFields[`socialLinks.${key}`] = cleaned;
      }
    }
  }

  if (input.clearTalkingCharacter === true) {
    updateFields['talkingCharacter.closedUrl'] = '';
    updateFields['talkingCharacter.closedPath'] = '';
    updateFields['talkingCharacter.halfUrl'] = '';
    updateFields['talkingCharacter.halfPath'] = '';
    updateFields['talkingCharacter.openUrl'] = '';
    updateFields['talkingCharacter.openPath'] = '';
  }

  if (Object.keys(updateFields).length > 0) {
    await UserProfile.findOneAndUpdate(
      { userId: authUser.id },
      { $set: updateFields, $setOnInsert: { userId: authUser.id } },
      { upsert: true, returnDocument: 'after' },
    );
  }

  return getUserProfile(authUser);
}

const VALID_POSES = new Set<TalkingCharacterPose>(['closed', 'half', 'open']);

export async function uploadTalkingCharacterPose(
  authUser: AuthenticatedUser,
  params: { pose: TalkingCharacterPose; dataUrl: string },
) {
  if (!VALID_POSES.has(params.pose)) {
    throw new AppError('pose must be one of closed, half, or open', 400, 'VALIDATION_ERROR');
  }
  const saved = await saveUploadedStudioMedia({
    dataUrl: params.dataUrl,
    postType: 'Image',
  });
  await UserProfile.findOneAndUpdate(
    { userId: authUser.id },
    {
      $set: {
        [`talkingCharacter.${params.pose}Url`]: saved.mediaUrl,
        [`talkingCharacter.${params.pose}Path`]: saved.mediaPath,
      },
      $setOnInsert: { userId: authUser.id },
    },
    { upsert: true, returnDocument: 'after' },
  );
  return getUserProfile(authUser);
}
