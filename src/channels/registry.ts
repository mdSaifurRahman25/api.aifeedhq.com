import { AppError } from '../core/errors.js';
import { facebookAdapter } from './facebook.adapter.js';
import { instagramAdapter } from './instagram.adapter.js';
import { linkedInAdapter } from './linkedin.adapter.js';
import { pinterestAdapter } from './pinterest.adapter.js';
import { tiktokAdapter } from './tiktok.adapter.js';
import { ChannelPostType, SocialChannelAdapter, SocialPlatform } from './types.js';
import { xAdapter } from './x.adapter.js';

const ADAPTERS: Partial<Record<SocialPlatform, SocialChannelAdapter>> = {
  facebook: facebookAdapter,
  instagram: instagramAdapter,
  linkedin: linkedInAdapter,
  pinterest: pinterestAdapter,
  x: xAdapter,
  tiktok: tiktokAdapter,
};

/**
 * Returns the `SocialChannelAdapter` registered for `platform`.
 */
export function getSocialChannelAdapter(platform: SocialPlatform): SocialChannelAdapter {
  const adapter = ADAPTERS[platform];
  if (!adapter) {
    throw new AppError(
      `SocialChannel platform "${platform}" is not enabled yet.`,
      400,
      'VALIDATION_ERROR',
    );
  }
  return adapter;
}

/**
 * Validates whether `platform` supports `postType` before spending AI/FFmpeg quota.
 */
export function assertChannelSupportsPostType(
  platform: SocialPlatform,
  postType: ChannelPostType,
): void {
  const adapter = getSocialChannelAdapter(platform);
  if (!adapter.supportedPostTypes.has(postType)) {
    throw new AppError(
      `Platform "${platform}" does not support "${postType}" posts. Supported: ${Array.from(
        adapter.supportedPostTypes,
      ).join(', ')}.`,
      400,
      'VALIDATION_ERROR',
    );
  }
}

export function listSupportedChannelPlatforms(): SocialPlatform[] {
  return Object.keys(ADAPTERS) as SocialPlatform[];
}
