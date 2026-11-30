import { isSmtpConfigured } from '../../core/mailer.js';
import {
  findPlatformUserById,
  updatePlatformUserName,
} from '../../core/userLookup.js';
import { AuthenticatedUser } from '../../middleware/requireAuth.js';
import { ISocialLinks, IUserProfile, UserProfile } from './profile.model.js';

export interface UpdateProfileInput {
  name?: string;
  phone?: string;
  bio?: string;
  avatarUrl?: string;
  timezone?: string;
  socialLinks?: ISocialLinks;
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

export async function getUserProfile(authUser: AuthenticatedUser): Promise<{
  user: AuthenticatedUser;
  profile: IUserProfile;
  smtpConfigured: boolean;
}> {
  const [freshUser, profile] = await Promise.all([
    findPlatformUserById(authUser.id),
    UserProfile.findOneAndUpdate(
      { userId: authUser.id },
      { $setOnInsert: { userId: authUser.id, timezone: 'Asia/Dhaka' } },
      { upsert: true, returnDocument: 'after' },
    ),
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
  if (timezone !== undefined && timezone) updateFields.timezone = timezone;

  if (input.socialLinks && typeof input.socialLinks === 'object') {
    for (const key of SOCIAL_KEYS) {
      const cleaned = sanitizeString(input.socialLinks[key], 300);
      if (cleaned !== undefined) {
        updateFields[`socialLinks.${key}`] = cleaned;
      }
    }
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
