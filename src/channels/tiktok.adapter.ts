import fs from 'node:fs/promises';
import { AppError } from '../core/errors.js';
import { MetaApiError } from '../modules/posts/metaPublisher.service.js';
import {
  ChannelCredentialsCheckResult,
  ChannelPostType,
  ChannelPublishPayload,
  ChannelPublishResult,
  ChannelTarget,
  SocialChannelAdapter,
} from './types.js';

const TIKTOK_API_BASE = 'https://open.tiktokapis.com/v2';

async function parseTikTokJson<T>(res: Response, action: string): Promise<T> {
  const text = await res.text();
  let json: {
    data?: T;
    error?: { code?: string; message?: string };
  } = {};
  try {
    json = text ? (JSON.parse(text) as typeof json) : {};
  } catch {
    throw new MetaApiError(`TikTok API ${action} returned non-JSON (${res.status})`, 502);
  }

  const errCode = json.error?.code;
  if (!res.ok || (errCode && errCode !== 'ok')) {
    const msg =
      json.error?.message || `TikTok API ${action} failed (${res.status})`;
    const statusCode =
      errCode === 'access_token_invalid' || res.status === 401
        ? 401
        : res.status >= 400
          ? res.status
          : 502;
    throw new MetaApiError(msg, statusCode);
  }

  return (json.data || {}) as T;
}

function isExternalPublicUrl(url: string): boolean {
  return (
    (url.startsWith('https://') || url.startsWith('http://')) &&
    !url.includes('localhost') &&
    !url.includes('127.0.0.1')
  );
}

/**
 * TikTok Content Posting API v2 adapter (`Image`, `Reel`, `Long_Video`).
 * Uses `PULL_FROM_URL` when media is hosted on Cloudflare R2 / public CDN,
 * and falls back to `FILE_UPLOAD` when only a local rendered file is available.
 */
export class TikTokChannelAdapter implements SocialChannelAdapter {
  readonly platform = 'tiktok' as const;
  readonly supportedPostTypes: ReadonlySet<ChannelPostType> = new Set([
    'Image',
    'Carousel',
    'Reel',
    'Long_Video',
  ]);

  async validateCredentials(
    externalAccountId: string,
    accessToken: string,
  ): Promise<ChannelCredentialsCheckResult> {
    if (!accessToken.trim()) {
      throw new AppError(
        'TikTok OAuth Access Token is required',
        400,
        'VALIDATION_ERROR',
      );
    }

    const res = await fetch(
      `${TIKTOK_API_BASE}/user/info/?fields=open_id,display_name,avatar_url`,
      {
        headers: { Authorization: `Bearer ${accessToken.trim()}` },
      },
    );
    const data = await parseTikTokJson<{
      user?: { open_id?: string; display_name?: string };
    }>(res, 'tiktokUserInfo');

    const openId = data.user?.open_id || externalAccountId.trim();
    if (!openId) {
      throw new MetaApiError('TikTok API did not return open_id', 401);
    }

    return {
      valid: true,
      externalAccountId: openId,
      displayName: data.user?.display_name || openId,
    };
  }

  async publishPost(
    _channel: ChannelTarget,
    accessToken: string,
    payload: ChannelPublishPayload,
  ): Promise<ChannelPublishResult> {
    if (!this.supportedPostTypes.has(payload.postType)) {
      throw new AppError(
        `TikTok channel does not support post type "${payload.postType}"`,
        400,
        'VALIDATION_ERROR',
      );
    }

    const defaultPrivacy = process.env.TIKTOK_DEFAULT_PRIVACY?.trim() || 'SELF_ONLY';

    if (payload.postType === 'Image' || payload.postType === 'Carousel') {
      const urls = (
        payload.postType === 'Carousel' && payload.mediaUrls && payload.mediaUrls.length > 0
          ? payload.mediaUrls
          : [payload.mediaUrl]
      )
        .filter(Boolean)
        .slice(0, 10);

      if (urls.length === 0 || urls.some((u) => !isExternalPublicUrl(u))) {
        throw new AppError(
          'TikTok photo/carousel publishing requires public external media URLs (enable Cloudflare R2 / PUBLIC_BASE_URL)',
          400,
          'VALIDATION_ERROR',
        );
      }

      const photoRes = await fetch(`${TIKTOK_API_BASE}/post/publish/content/init/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({
          post_info: {
            title: payload.topic.slice(0, 90),
            description: payload.caption.slice(0, 4000),
            privacy_level: defaultPrivacy,
            disable_comment: false,
          },
          source_info: {
            source: 'PULL_FROM_URL',
            photo_cover_index: 0,
            photo_images: urls,
          },
          post_mode: 'DIRECT_POST',
          media_type: 'PHOTO',
        }),
      });

      const photoData = await parseTikTokJson<{ publish_id?: string }>(
        photoRes,
        'tiktokPhotoInit',
      );
      return {
        remotePostId: photoData.publish_id || '',
        finalStatus: 'Published',
      };
    }

    // Video (Reel / Long_Video)
    if (isExternalPublicUrl(payload.mediaUrl)) {
      const initRes = await fetch(`${TIKTOK_API_BASE}/post/publish/video/init/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({
          post_info: {
            title: payload.caption.slice(0, 2200),
            privacy_level: defaultPrivacy,
            disable_duet: false,
            disable_comment: false,
            disable_stitch: false,
          },
          source_info: {
            source: 'PULL_FROM_URL',
            video_url: payload.mediaUrl,
          },
        }),
      });

      const initData = await parseTikTokJson<{ publish_id?: string }>(
        initRes,
        'tiktokVideoPullInit',
      );
      return {
        remotePostId: initData.publish_id || '',
        finalStatus: 'Published',
      };
    }

    // Local FILE_UPLOAD fallback when no public external URL is configured
    let videoBuffer: Buffer | null = null;
    if (payload.mediaPath) {
      videoBuffer = await fs.readFile(payload.mediaPath).catch(() => null);
    }
    if (!videoBuffer && payload.mediaUrl) {
      const dl = await fetch(payload.mediaUrl);
      if (dl.ok) {
        videoBuffer = Buffer.from(await dl.arrayBuffer());
      }
    }
    if (!videoBuffer || videoBuffer.byteLength === 0) {
      throw new AppError(
        'Rendered video file or public URL is required for TikTok publishing',
        400,
        'VALIDATION_ERROR',
      );
    }

    const size = videoBuffer.byteLength;
    const initRes = await fetch(`${TIKTOK_API_BASE}/post/publish/video/init/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        post_info: {
          title: payload.caption.slice(0, 2200),
          privacy_level: defaultPrivacy,
          disable_duet: false,
          disable_comment: false,
          disable_stitch: false,
        },
        source_info: {
          source: 'FILE_UPLOAD',
          video_size: size,
          chunk_size: size,
          total_chunk_count: 1,
        },
      }),
    });

    const initData = await parseTikTokJson<{
      publish_id?: string;
      upload_url?: string;
    }>(initRes, 'tiktokVideoFileInit');

    if (!initData.upload_url) {
      throw new MetaApiError('TikTok FILE_UPLOAD init did not return upload_url', 502);
    }

    const putRes = await fetch(initData.upload_url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(size),
        'Content-Range': `bytes 0-${size - 1}/${size}`,
      },
      body: new Uint8Array(videoBuffer),
    });

    if (!putRes.ok) {
      throw new MetaApiError(`TikTok video chunk upload failed (${putRes.status})`, 502);
    }

    return {
      remotePostId: initData.publish_id || '',
      finalStatus: 'Published',
    };
  }

  async publishStoryLive(): Promise<ChannelPublishResult> {
    throw new AppError(
      'TikTok channel does not support Meta-style Stories via this endpoint',
      400,
      'VALIDATION_ERROR',
    );
  }

  async fetchPostCaption(_remotePostId: string, _accessToken: string): Promise<string> {
    return '';
  }

  async replyToComment(): Promise<string> {
    throw new AppError(
      'TikTok automated public comment reply requires approved Display/Business Comment permissions',
      400,
      'VALIDATION_ERROR',
    );
  }

  async commentOnPost() {
    return {
      remoteCommentId: '',
      skipped: true,
      reason: 'TikTok API does not support automated post comments on Content Posting API',
    };
  }

  async replyToMessage(): Promise<string> {
    throw new AppError(
      'TikTok automated DM reply is not available on standard Content Posting API',
      400,
      'VALIDATION_ERROR',
    );
  }
}

export const tiktokAdapter = new TikTokChannelAdapter();
