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

const PINTEREST_API_BASE = 'https://api.pinterest.com/v5';

async function parsePinterestJson<T>(res: Response, action: string): Promise<T> {
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new MetaApiError(`Pinterest API ${action} returned non-JSON (${res.status})`, 502);
  }

  if (!res.ok) {
    const msg =
      (typeof json.message === 'string' && json.message) ||
      `Pinterest API ${action} failed (${res.status})`;
    throw new MetaApiError(msg, res.status >= 400 ? res.status : 502);
  }
  return json as T;
}

async function loadBinaryMedia(mediaPath: string, mediaUrl: string): Promise<Buffer> {
  if (mediaPath) {
    try {
      return await fs.readFile(mediaPath);
    } catch {
      // Fall back to mediaUrl download
    }
  }
  if (mediaUrl) {
    const res = await fetch(mediaUrl);
    if (!res.ok) {
      throw new AppError(
        `Failed to fetch media for Pinterest upload (${res.status})`,
        502,
        'UPSTREAM_PROVIDER_ERROR',
      );
    }
    return Buffer.from(await res.arrayBuffer());
  }
  throw new AppError(
    'Image or video asset is required for Pinterest Pin',
    400,
    'VALIDATION_ERROR',
  );
}

/**
 * Pinterest API v5 adapter (`Image`, `Reel`, `Long_Video` Pins).
 */
export class PinterestChannelAdapter implements SocialChannelAdapter {
  readonly platform = 'pinterest' as const;
  readonly supportedPostTypes: ReadonlySet<ChannelPostType> = new Set([
    'Image',
    'Reel',
    'Long_Video',
  ]);

  async validateCredentials(
    externalAccountId: string,
    accessToken: string,
  ): Promise<ChannelCredentialsCheckResult> {
    if (!externalAccountId.trim() || !accessToken.trim()) {
      throw new AppError(
        'Pinterest Board ID and OAuth Access Token are required',
        400,
        'VALIDATION_ERROR',
      );
    }

    const userRes = await fetch(`${PINTEREST_API_BASE}/user_account`, {
      headers: { Authorization: `Bearer ${accessToken.trim()}` },
    });
    const profile = await parsePinterestJson<{
      username?: string;
      business_name?: string;
    }>(userRes, 'pinterestUserAccount');

    const boardRes = await fetch(
      `${PINTEREST_API_BASE}/boards/${encodeURIComponent(externalAccountId.trim())}`,
      {
        headers: { Authorization: `Bearer ${accessToken.trim()}` },
      },
    );
    let boardName = '';
    if (boardRes.ok) {
      const boardJson = (await boardRes.json()) as { name?: string };
      boardName = boardJson.name || '';
    }

    return {
      valid: true,
      externalAccountId: externalAccountId.trim(),
      displayName:
        boardName ||
        (profile.username ? `@${profile.username}` : '') ||
        profile.business_name ||
        externalAccountId.trim(),
    };
  }

  async publishPost(
    channel: ChannelTarget,
    accessToken: string,
    payload: ChannelPublishPayload,
  ): Promise<ChannelPublishResult> {
    if (!this.supportedPostTypes.has(payload.postType)) {
      throw new AppError(
        `Pinterest channel does not support post type "${payload.postType}"`,
        400,
        'VALIDATION_ERROR',
      );
    }

    const boardId = channel.externalAccountId.trim();
    if (!boardId) {
      throw new AppError('Pinterest Board ID is required', 400, 'VALIDATION_ERROR');
    }

    let mediaSource: Record<string, unknown>;
    const isRemoteHttp =
      payload.mediaUrl.startsWith('https://') ||
      (payload.mediaUrl.startsWith('http://') && !payload.mediaUrl.includes('localhost'));

    if (payload.postType === 'Image') {
      if (isRemoteHttp) {
        mediaSource = {
          source_type: 'image_url',
          url: payload.mediaUrl,
        };
      } else {
        const buffer = await loadBinaryMedia(payload.mediaPath, payload.mediaUrl);
        mediaSource = {
          source_type: 'image_base64',
          content_type: payload.mediaPath.toLowerCase().endsWith('.jpg')
            ? 'image/jpeg'
            : 'image/png',
          data: buffer.toString('base64'),
        };
      }
    } else {
      // Video Pin (Reel / Long_Video) via Pinterest /v5/media upload registration
      const videoBuffer = await loadBinaryMedia(payload.mediaPath, payload.mediaUrl);
      const regRes = await fetch(`${PINTEREST_API_BASE}/media`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ media_type: 'video' }),
      });
      const regData = await parsePinterestJson<{
        media_id?: string;
        upload_url?: string;
        upload_parameters?: Record<string, string>;
      }>(regRes, 'pinterestRegisterVideo');

      if (!regData.media_id || !regData.upload_url) {
        throw new MetaApiError('Pinterest media registration missing upload_url', 502);
      }

      const form = new FormData();
      if (regData.upload_parameters) {
        for (const [k, v] of Object.entries(regData.upload_parameters)) {
          form.append(k, v);
        }
      }
      form.append(
        'file',
        new Blob([new Uint8Array(videoBuffer)], { type: 'video/mp4' }),
        'video.mp4',
      );

      const uploadRes = await fetch(regData.upload_url, {
        method: 'POST',
        body: form,
      });
      if (!uploadRes.ok) {
        throw new MetaApiError(
          `Pinterest video S3 upload failed (${uploadRes.status})`,
          502,
        );
      }

      mediaSource = {
        source_type: 'video_id',
        media_id: regData.media_id,
      };
    }

    const pinRes = await fetch(`${PINTEREST_API_BASE}/pins`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        board_id: boardId,
        title: payload.topic.slice(0, 100),
        description: payload.caption.slice(0, 800),
        media_source: mediaSource,
      }),
    });

    const pinData = await parsePinterestJson<{ id?: string }>(pinRes, 'pinterestCreatePin');
    return {
      remotePostId: pinData.id || '',
      finalStatus: 'Published',
    };
  }

  async publishStoryLive(): Promise<ChannelPublishResult> {
    throw new AppError(
      'Pinterest channel does not support Story publishing',
      400,
      'VALIDATION_ERROR',
    );
  }

  async fetchPostCaption(remotePostId: string, accessToken: string): Promise<string> {
    if (!remotePostId || !accessToken) return '';
    try {
      const res = await fetch(
        `${PINTEREST_API_BASE}/pins/${encodeURIComponent(remotePostId)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (!res.ok) return '';
      const json = (await res.json()) as { description?: string; title?: string };
      return json.description || json.title || '';
    } catch {
      return '';
    }
  }

  async replyToComment(): Promise<string> {
    throw new AppError(
      'Pinterest API v5 does not support automated comment replies',
      400,
      'VALIDATION_ERROR',
    );
  }

  async commentOnPost() {
    return {
      remoteCommentId: '',
      skipped: true,
      reason: 'Pinterest API v5 does not support automated post comments',
    };
  }

  async replyToMessage(): Promise<string> {
    throw new AppError(
      'Pinterest API v5 does not support direct message replies',
      400,
      'VALIDATION_ERROR',
    );
  }
}

export const pinterestAdapter = new PinterestChannelAdapter();
