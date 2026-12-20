import { AuthenticatedUser } from '../../middleware/requireAuth.js';
import { IUserProfile } from './profile.model.js';

export function serializeUserProfile(params: {
  user: AuthenticatedUser;
  profile: IUserProfile;
  smtpConfigured: boolean;
  fallbackAvatarUrl?: string;
}) {
  const resolvedAvatarUrl =
    params.profile.avatarUrl || params.fallbackAvatarUrl || '';
  return {
    user: {
      id: params.user.id,
      name: params.user.name || '',
      email: params.user.email || '',
      emailVerified: Boolean(params.user.emailVerified),
      platformRole: params.user.platformRole,
      avatarUrl: resolvedAvatarUrl,
    },
    profile: {
      phone: params.profile.phone || '',
      bio: params.profile.bio || '',
      avatarUrl: resolvedAvatarUrl,
      hasCustomAvatar: Boolean(params.profile.avatarUrl),
      hasGoogleAvatar: Boolean(params.fallbackAvatarUrl),
      timezone: params.profile.timezone || 'UTC',
      longVideoImagesPerMinute:
        params.profile.longVideoImagesPerMinute === 8 ||
        params.profile.longVideoImagesPerMinute === 10
          ? params.profile.longVideoImagesPerMinute
          : 6,
      longVideoSubtitleStyle: params.profile.longVideoSubtitleStyle || 'pill',
      longVideoResolution:
        params.profile.longVideoResolution === '1080p' ? '1080p' : '720p',
      socialLinks: {
        facebook: params.profile.socialLinks?.facebook || '',
        instagram: params.profile.socialLinks?.instagram || '',
        linkedin: params.profile.socialLinks?.linkedin || '',
        pinterest: params.profile.socialLinks?.pinterest || '',
        x: params.profile.socialLinks?.x || '',
        tiktok: params.profile.socialLinks?.tiktok || '',
        youtube: params.profile.socialLinks?.youtube || '',
        website: params.profile.socialLinks?.website || '',
      },
      talkingCharacter: {
        closedUrl: params.profile.talkingCharacter?.closedUrl || '',
        closedPath: params.profile.talkingCharacter?.closedPath || '',
        halfUrl: params.profile.talkingCharacter?.halfUrl || '',
        halfPath: params.profile.talkingCharacter?.halfPath || '',
        openUrl: params.profile.talkingCharacter?.openUrl || '',
        openPath: params.profile.talkingCharacter?.openPath || '',
      },
      updatedAt: params.profile.updatedAt,
    },
    smtpConfigured: params.smtpConfigured,
  };
}
