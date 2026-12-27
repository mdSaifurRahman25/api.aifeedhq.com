import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../../core/errors.js';
import { isSmtpConfigured } from '../../core/mailer.js';
import {
  getPublicBaseUrl,
  isObjectStorageConfigured,
  resolveManagedMediaLocalPath,
  uploadMediaToObjectStorage,
} from '../../core/storage.js';
import { isValidIanaTimeZone, normalizeTimeZone } from '../../core/timezone.js';
import {
  findPlatformUserById,
  updatePlatformUserName,
} from '../../core/userLookup.js';
import { AuthenticatedUser } from '../../middleware/requireAuth.js';
import { decodeImageDataUrl } from '../content/content.service.js';
import {
  extractProfileAvatarBinary,
  extractTalkingCharacterPoseBinary,
  ISocialLinks,
  ITalkingCharacter,
  IUserProfile,
  LongVideoImagesPerMinute,
  LongVideoResolution,
  LongVideoSubtitleStyle,
  TalkingCharacterPose,
  UserProfile,
} from './profile.model.js';

export type {
  LongVideoImagesPerMinute,
  LongVideoResolution,
  LongVideoSubtitleStyle,
  TalkingCharacterPose,
};

const VALID_POSES = new Set<TalkingCharacterPose>(['closed', 'half', 'open']);

function resolvePoseBaseUrl(originHint?: string): string {
  const configured = getPublicBaseUrl();
  if (
    originHint &&
    (configured.includes('localhost') || configured.includes('127.0.0.1')) &&
    !originHint.includes('localhost') &&
    !originHint.includes('127.0.0.1')
  ) {
    return originHint.replace(/\/+$/, '');
  }
  return configured;
}

function buildPersistentPosePublicUrl(
  userId: string,
  pose: TalkingCharacterPose,
  originHint?: string,
  version = Date.now(),
): string {
  const base = resolvePoseBaseUrl(originHint);
  return `${base}/api/v1/profile/character-pose/${encodeURIComponent(userId)}/${pose}?v=${version}`;
}

function inferImageContentTypeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

async function migrateLegacyLocalPosePosesIfPresent(
  profile: IUserProfile,
  originHint?: string,
): Promise<void> {
  const tc = profile.talkingCharacter;
  if (!tc) return;

  const updates: Record<string, unknown> = {};
  for (const pose of ['closed', 'half', 'open'] as const) {
    const existingBin = extractTalkingCharacterPoseBinary(tc, pose);
    const currentUrl =
      pose === 'closed' ? tc.closedUrl : pose === 'half' ? tc.halfUrl : tc.openUrl;
    const currentPath =
      pose === 'closed' ? tc.closedPath : pose === 'half' ? tc.halfPath : tc.openPath;

    if (existingBin) {
      if (currentUrl && currentUrl.includes('/uploads/')) {
        updates[`talkingCharacter.${pose}Url`] = buildPersistentPosePublicUrl(
          profile.userId,
          pose,
          originHint,
        );
        updates[`talkingCharacter.${pose}Path`] = '';
      }
      continue;
    }

    const localPath = resolveManagedMediaLocalPath(currentPath, currentUrl);
    if (!localPath) continue;
    try {
      const buf = await fs.readFile(localPath);
      if (buf.byteLength > 0 && buf.byteLength <= 3 * 1024 * 1024) {
        const contentType = inferImageContentTypeFromPath(localPath);
        updates[`talkingCharacter.${pose}Data`] = buf;
        updates[`talkingCharacter.${pose}ContentType`] = contentType;
        updates[`talkingCharacter.${pose}Url`] = buildPersistentPosePublicUrl(
          profile.userId,
          pose,
          originHint,
        );
        updates[`talkingCharacter.${pose}Path`] = '';
      }
    } catch {
      // Legacy local file already removed on ephemeral container disk
    }
  }

  if (Object.keys(updates).length > 0) {
    await UserProfile.updateOne({ userId: profile.userId }, { $set: updates });
    for (const pose of ['closed', 'half', 'open'] as const) {
      const nextUrl = updates[`talkingCharacter.${pose}Url`];
      if (typeof nextUrl === 'string') {
        (profile.talkingCharacter as Record<string, unknown>)[`${pose}Url`] = nextUrl;
        (profile.talkingCharacter as Record<string, unknown>)[`${pose}Path`] = '';
      }
    }
  }
}

export interface UpdateProfileInput {
  name?: string;
  phone?: string;
  bio?: string;
  avatarUrl?: string;
  clearAvatar?: boolean;
  timezone?: string;
  longVideoImagesPerMinute?: LongVideoImagesPerMinute;
  longVideoSubtitleStyle?: LongVideoSubtitleStyle;
  longVideoResolution?: LongVideoResolution;
  socialLinks?: ISocialLinks;
  clearTalkingCharacter?: boolean;
}

const VALID_LONG_VIDEO_PACE = new Set<LongVideoImagesPerMinute>([6, 8, 10]);
const VALID_LONG_VIDEO_SUBTITLE_STYLES = new Set<LongVideoSubtitleStyle>([
  'pill',
  'yellow',
  'outline',
  'ocean',
  'gold',
  'none',
]);
const VALID_LONG_VIDEO_RESOLUTIONS = new Set<LongVideoResolution>(['720p', '1080p']);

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
  originHint?: string,
): Promise<{
  user: AuthenticatedUser;
  profile: IUserProfile;
  smtpConfigured: boolean;
  fallbackAvatarUrl: string;
}> {
  const [freshUser, profile] = await Promise.all([
    findPlatformUserById(authUser.id),
    ensureUserProfile(authUser.id, detectedTimeZone),
  ]);
  await migrateLegacyLocalPosePosesIfPresent(profile, originHint);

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
    fallbackAvatarUrl: freshUser?.image || '',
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
  if (input.clearAvatar === true) {
    updateFields.avatarUrl = '';
    updateFields.avatarData = Buffer.alloc(0);
    updateFields.avatarContentType = '';
  } else if (avatarUrl !== undefined) {
    if (avatarUrl) {
      let validAvatarUrl = false;
      try {
        const parsed = new URL(avatarUrl);
        validAvatarUrl = parsed.protocol === 'https:' || parsed.protocol === 'http:';
      } catch {
        validAvatarUrl = avatarUrl.startsWith('/uploads/') || avatarUrl.startsWith('/api/');
      }
      if (!validAvatarUrl) {
        throw new AppError(
          'avatarUrl must be an http/https URL or relative upload path',
          400,
          'VALIDATION_ERROR',
        );
      }
    }
    updateFields.avatarUrl = avatarUrl;
  }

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

  if (input.longVideoImagesPerMinute !== undefined) {
    const parsedPace = Number(input.longVideoImagesPerMinute) as LongVideoImagesPerMinute;
    if (!VALID_LONG_VIDEO_PACE.has(parsedPace)) {
      throw new AppError(
        'longVideoImagesPerMinute must be 6, 8, or 10',
        400,
        'VALIDATION_ERROR',
      );
    }
    updateFields.longVideoImagesPerMinute = parsedPace;
  }

  if (input.longVideoSubtitleStyle !== undefined) {
    const cleanStyle = String(input.longVideoSubtitleStyle).trim() as LongVideoSubtitleStyle;
    if (!VALID_LONG_VIDEO_SUBTITLE_STYLES.has(cleanStyle)) {
      throw new AppError(
        'longVideoSubtitleStyle must be one of pill, yellow, outline, ocean, gold, or none',
        400,
        'VALIDATION_ERROR',
      );
    }
    updateFields.longVideoSubtitleStyle = cleanStyle;
  }

  if (input.longVideoResolution !== undefined) {
    const cleanRes = String(input.longVideoResolution).trim() as LongVideoResolution;
    if (!VALID_LONG_VIDEO_RESOLUTIONS.has(cleanRes)) {
      throw new AppError(
        'longVideoResolution must be 720p or 1080p',
        400,
        'VALIDATION_ERROR',
      );
    }
    updateFields.longVideoResolution = cleanRes;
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
    updateFields['talkingCharacter.closedData'] = Buffer.alloc(0);
    updateFields['talkingCharacter.closedContentType'] = '';
    updateFields['talkingCharacter.halfUrl'] = '';
    updateFields['talkingCharacter.halfPath'] = '';
    updateFields['talkingCharacter.halfData'] = Buffer.alloc(0);
    updateFields['talkingCharacter.halfContentType'] = '';
    updateFields['talkingCharacter.openUrl'] = '';
    updateFields['talkingCharacter.openPath'] = '';
    updateFields['talkingCharacter.openData'] = Buffer.alloc(0);
    updateFields['talkingCharacter.openContentType'] = '';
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

export async function uploadTalkingCharacterPose(
  authUser: AuthenticatedUser,
  params: { pose: TalkingCharacterPose; dataUrl: string; originHint?: string },
) {
  if (!VALID_POSES.has(params.pose)) {
    throw new AppError('pose must be one of closed, half, or open', 400, 'VALIDATION_ERROR');
  }
  const { ext, contentType, buffer } = decodeImageDataUrl(params.dataUrl);
  if (buffer.byteLength > 3 * 1024 * 1024) {
    throw new AppError(
      'Presenter pose photo must be 3 MB or less so it loads reliably on mobile.',
      400,
      'VALIDATION_ERROR',
    );
  }

  let persistedUrl = buildPersistentPosePublicUrl(
    authUser.id,
    params.pose,
    params.originHint,
  );
  if (isObjectStorageConfigured()) {
    const stored = await uploadMediaToObjectStorage({
      buffer,
      key: `profile-characters/${authUser.id}-${params.pose}-${Date.now()}.${ext}`,
      contentType,
    });
    if (stored.provider === 'r2' && stored.url) {
      persistedUrl = stored.url;
    }
  }

  await UserProfile.findOneAndUpdate(
    { userId: authUser.id },
    {
      $set: {
        [`talkingCharacter.${params.pose}Url`]: persistedUrl,
        [`talkingCharacter.${params.pose}Path`]: '',
        [`talkingCharacter.${params.pose}Data`]: buffer,
        [`talkingCharacter.${params.pose}ContentType`]: contentType,
      },
      $setOnInsert: { userId: authUser.id },
    },
    { upsert: true, returnDocument: 'after' },
  );
  return getUserProfile(authUser, undefined, params.originHint);
}

export async function getTalkingCharacterPoseBinary(params: {
  userId: string;
  pose: TalkingCharacterPose;
}): Promise<{ buffer: Buffer; contentType: string }> {
  if (!VALID_POSES.has(params.pose)) {
    throw new AppError('Invalid character pose', 400, 'VALIDATION_ERROR');
  }
  const cleanUserId = params.userId.trim();
  if (!cleanUserId) {
    throw new AppError('userId is required', 400, 'VALIDATION_ERROR');
  }

  const profile = await UserProfile.findOne({ userId: cleanUserId })
    .select('talkingCharacter')
    .lean<{ talkingCharacter?: ITalkingCharacter }>();
  if (!profile?.talkingCharacter) {
    throw new AppError('Presenter pose photo not found', 404, 'NOT_FOUND');
  }

  const stored = extractTalkingCharacterPoseBinary(profile.talkingCharacter, params.pose);
  if (stored) {
    return stored;
  }

  // Fallback for legacy pre-fix local uploads if still on disk
  const poseUrl =
    params.pose === 'closed'
      ? profile.talkingCharacter.closedUrl
      : params.pose === 'half'
        ? profile.talkingCharacter.halfUrl
        : profile.talkingCharacter.openUrl;
  const posePath =
    params.pose === 'closed'
      ? profile.talkingCharacter.closedPath
      : params.pose === 'half'
        ? profile.talkingCharacter.halfPath
        : profile.talkingCharacter.openPath;
  const localPath = resolveManagedMediaLocalPath(posePath, poseUrl);
  if (localPath) {
    try {
      const buf = await fs.readFile(localPath);
      if (buf.byteLength > 0) {
        const contentType = inferImageContentTypeFromPath(localPath);
        await UserProfile.updateOne(
          { userId: cleanUserId },
          {
            $set: {
              [`talkingCharacter.${params.pose}Data`]: buf,
              [`talkingCharacter.${params.pose}ContentType`]: contentType,
              [`talkingCharacter.${params.pose}Path`]: '',
            },
          },
        ).catch(() => undefined);
        return { buffer: buf, contentType };
      }
    } catch {
      // Legacy local file already removed
    }
  }

  throw new AppError('Presenter pose photo not found', 404, 'NOT_FOUND');
}

export async function uploadUserAvatar(
  authUser: AuthenticatedUser,
  params: { dataUrl: string; originHint?: string },
) {
  const decoded = decodeImageDataUrl(params.dataUrl);
  if (!decoded || decoded.buffer.byteLength === 0) {
    throw new AppError(
      'Invalid avatar image. Please upload a PNG, JPG, or WEBP image.',
      400,
      'VALIDATION_ERROR',
    );
  }
  if (decoded.buffer.byteLength > 2 * 1024 * 1024) {
    throw new AppError(
      'Avatar photo is too large (max 2MB after compression).',
      400,
      'VALIDATION_ERROR',
    );
  }

  const contentType =
    decoded.ext === 'jpg' || decoded.ext === 'jpeg'
      ? 'image/jpeg'
      : decoded.ext === 'webp'
        ? 'image/webp'
        : 'image/png';

  const base = resolvePoseBaseUrl(params.originHint);
  let publicUrl = `${base}/api/v1/profile/avatar/${encodeURIComponent(authUser.id)}?v=${Date.now()}`;

  if (isObjectStorageConfigured()) {
    try {
      const uploaded = await uploadMediaToObjectStorage({
        buffer: decoded.buffer,
        contentType,
        key: `avatars/${authUser.id}/avatar-${Date.now()}.${decoded.ext}`,
      });
      if (uploaded?.url) {
        publicUrl = uploaded.url;
      }
    } catch {
      // Fallback safely to persistent MongoDB binary serving URL
    }
  }

  await UserProfile.findOneAndUpdate(
    { userId: authUser.id },
    {
      $set: {
        avatarUrl: publicUrl,
        avatarData: decoded.buffer,
        avatarContentType: contentType,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  return getUserProfile(authUser, undefined, params.originHint);
}

export async function getUserAvatarBinary(userId: string): Promise<{
  buffer: Buffer;
  contentType: string;
}> {
  const cleanUserId = userId.trim();
  if (!cleanUserId) {
    throw new AppError('Avatar not found', 404, 'NOT_FOUND');
  }

  const profile = await UserProfile.findOne({ userId: cleanUserId }).select(
    'avatarData avatarContentType',
  );
  const extracted = extractProfileAvatarBinary(profile);
  if (extracted) {
    return extracted;
  }

  throw new AppError('Avatar not found', 404, 'NOT_FOUND');
}

export async function resolveUserLongVideoPreferences(userId?: string): Promise<{
  imagesPerMinute: LongVideoImagesPerMinute;
  subtitleStyle: LongVideoSubtitleStyle;
  resolution: LongVideoResolution;
}> {
  const cleanId = userId?.trim();
  if (!cleanId) {
    return { imagesPerMinute: 6, subtitleStyle: 'pill', resolution: '720p' };
  }
  const profile = await UserProfile.findOne({ userId: cleanId })
    .select('longVideoImagesPerMinute longVideoSubtitleStyle longVideoResolution')
    .lean<{
      longVideoImagesPerMinute?: number;
      longVideoSubtitleStyle?: string;
      longVideoResolution?: string;
    }>();
  const rawPace = Number(profile?.longVideoImagesPerMinute) as LongVideoImagesPerMinute;
  const rawStyle = profile?.longVideoSubtitleStyle as LongVideoSubtitleStyle;
  const rawRes = profile?.longVideoResolution as LongVideoResolution;
  return {
    imagesPerMinute: VALID_LONG_VIDEO_PACE.has(rawPace) ? rawPace : 6,
    subtitleStyle: VALID_LONG_VIDEO_SUBTITLE_STYLES.has(rawStyle) ? rawStyle : 'pill',
    resolution: VALID_LONG_VIDEO_RESOLUTIONS.has(rawRes) ? rawRes : '720p',
  };
}
