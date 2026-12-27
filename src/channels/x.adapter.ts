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

const X_API_BASE = 'https://api.twitter.com/2';
const X_UPLOAD_BASE = 'https://upload.twitter.com/1.1/media/upload.json';

async function loadBinaryMedia(mediaPath: string, mediaUrl: string): Promise<Buffer> {
  if (mediaPath) {
    try {
      return await fs.readFile(mediaPath);
    } catch {
      // Fall back to mediaUrl fetch
    }
  }
  if (mediaUrl) {
    const res = await fetch(mediaUrl);
    if (!res.ok) {
      throw new AppError(
        `Failed to fetch media for X upload (${res.status})`,
        502,
        'UPSTREAM_PROVIDER_ERROR',
      );
    }
    return Buffer.from(await res.arrayBuffer());
  }
  throw new AppError(
    'Media file or URL is required for X media post',
    400,
    'VALIDATION_ERROR',
  );
}

async function parseXJson<T>(res: Response, action: string): Promise<T> {
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new MetaApiError(`X API ${action} returned non-JSON (${res.status})`, 502);
  }

  if (!res.ok) {
    const msg =
      (typeof json.detail === 'string' && json.detail) ||
      (typeof json.title === 'string' && json.title) ||
      `X API ${action} failed (${res.status})`;
    throw new MetaApiError(msg, res.status >= 400 ? res.status : 502);
  }
  return json as T;
}

async function uploadMediaToX(
  accessToken: string,
  buffer: Buffer,
  isVideo: boolean,
): Promise<string> {
  if (!isVideo) {
    const form = new FormData();
    form.append('media', new Blob([new Uint8Array(buffer)], { type: 'image/png' }));
    form.append('media_category', 'tweet_image');
    const res = await fetch(X_UPLOAD_BASE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      body: form,
    });
    const data = await parseXJson<{ media_id_string?: string; media_id?: string }>(
      res,
      'xUploadImage',
    );
    const id = data.media_id_string || String(data.media_id || '');
    if (!id) throw new MetaApiError('X media upload did not return media_id', 502);
    return id;
  }

  // Chunked INIT -> APPEND -> FINALIZE for video
  const initBody = new URLSearchParams({
    command: 'INIT',
    total_bytes: String(buffer.byteLength),
    media_type: 'video/mp4',
    media_category: 'tweet_video',
  });
  const initRes = await fetch(X_UPLOAD_BASE, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: initBody,
  });
  const initData = await parseXJson<{ media_id_string?: string; media_id?: string }>(
    initRes,
    'xVideoInit',
  );
  const mediaId = initData.media_id_string || String(initData.media_id || '');
  if (!mediaId) throw new MetaApiError('X video INIT did not return media_id', 502);

  const appendForm = new FormData();
  appendForm.append('command', 'APPEND');
  appendForm.append('media_id', mediaId);
  appendForm.append('segment_index', '0');
  appendForm.append('media', new Blob([new Uint8Array(buffer)], { type: 'video/mp4' }));

  const appendRes = await fetch(X_UPLOAD_BASE, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: appendForm,
  });
  if (!appendRes.ok) {
    throw new MetaApiError(`X video APPEND failed (${appendRes.status})`, 502);
  }

  const finalizeRes = await fetch(X_UPLOAD_BASE, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: new URLSearchParams({
      command: 'FINALIZE',
      media_id: mediaId,
    }),
  });
  await parseXJson(finalizeRes, 'xVideoFinalize');
  return mediaId;
}

/**
 * X (Twitter) API v2 adapter supporting `Text`, `Image`, `Reel` (short video), and `Long_Video`.
 */
export class XChannelAdapter implements SocialChannelAdapter {
  readonly platform = 'x' as const;
  readonly supportedPostTypes: ReadonlySet<ChannelPostType> = new Set([
    'Text',
    'Image',
    'Carousel',
    'Reel',
    'Long_Video',
  ]);

  async validateCredentials(
    _externalAccountId: string,
    accessToken: string,
  ): Promise<ChannelCredentialsCheckResult> {
    if (!accessToken.trim()) {
      throw new AppError('X OAuth Access Token is required', 400, 'VALIDATION_ERROR');
    }

    const res = await fetch(`${X_API_BASE}/users/me`, {
      headers: { Authorization: `Bearer ${accessToken.trim()}` },
    });
    const data = await parseXJson<{
      data?: { id?: string; username?: string; name?: string };
    }>(res, 'xValidateCredentials');

    if (!data.data?.id) {
      throw new MetaApiError('X API did not return user ID', 401);
    }

    return {
      valid: true,
      externalAccountId: data.data.id,
      displayName: data.data.username
        ? `@${data.data.username}`
        : data.data.name || data.data.id,
    };
  }

  async publishPost(
    _channel: ChannelTarget,
    accessToken: string,
    payload: ChannelPublishPayload,
  ): Promise<ChannelPublishResult> {
    if (!this.supportedPostTypes.has(payload.postType)) {
      throw new AppError(
        `X channel does not support post type "${payload.postType}"`,
        400,
        'VALIDATION_ERROR',
      );
    }

    const mediaIds: string[] = [];
    if (payload.postType === 'Carousel') {
      const urls = (
        payload.mediaUrls && payload.mediaUrls.length > 0 ? payload.mediaUrls : [payload.mediaUrl]
      )
        .filter(Boolean)
        .slice(0, 4);
      for (const slideUrl of urls) {
        const buf = await loadBinaryMedia(
          slideUrl === payload.mediaUrl ? payload.mediaPath : '',
          slideUrl,
        );
        const uploadedId = await uploadMediaToX(accessToken, buf, false);
        mediaIds.push(uploadedId);
      }
    } else if (payload.postType !== 'Text') {
      const isVideo =
        payload.postType === 'Reel' ||
        payload.postType === 'Long_Video' ||
        payload.mediaPath.toLowerCase().endsWith('.mp4') ||
        payload.mediaUrl.toLowerCase().endsWith('.mp4');
      const buffer = await loadBinaryMedia(payload.mediaPath, payload.mediaUrl);
      const uploadedId = await uploadMediaToX(accessToken, buffer, isVideo);
      mediaIds.push(uploadedId);
    }

    const tweetBody: Record<string, unknown> = {
      text: payload.caption.slice(0, 280),
    };
    if (mediaIds.length > 0) {
      tweetBody.media = { media_ids: mediaIds };
    }

    const res = await fetch(`${X_API_BASE}/tweets`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(tweetBody),
    });

    const data = await parseXJson<{ data?: { id?: string } }>(res, 'xPublishTweet');
    return {
      remotePostId: data.data?.id || '',
      finalStatus: 'Published',
    };
  }

  async publishStoryLive(): Promise<ChannelPublishResult> {
    throw new AppError(
      'X channel does not support Story publishing',
      400,
      'VALIDATION_ERROR',
    );
  }

  async fetchPostCaption(remotePostId: string, accessToken: string): Promise<string> {
    if (!remotePostId || !accessToken) return '';
    try {
      const res = await fetch(
        `${X_API_BASE}/tweets/${encodeURIComponent(remotePostId)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (!res.ok) return '';
      const json = (await res.json()) as { data?: { text?: string } };
      return json.data?.text || '';
    } catch {
      return '';
    }
  }

  async replyToComment(
    _channel: ChannelTarget,
    accessToken: string,
    commentId: string,
    replyText: string,
  ): Promise<string> {
    const res = await fetch(`${X_API_BASE}/tweets`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: replyText.slice(0, 280),
        reply: { in_reply_to_tweet_id: commentId },
      }),
    });
    const data = await parseXJson<{ data?: { id?: string } }>(res, 'xReplyTweet');
    return data.data?.id || '';
  }

  async commentOnPost(
    channel: ChannelTarget,
    accessToken: string,
    remotePostId: string,
    commentText: string,
  ) {
    const remoteCommentId = await this.replyToComment(
      channel,
      accessToken,
      remotePostId,
      commentText,
    );
    return { remoteCommentId };
  }

  async replyToMessage(
    _channel: ChannelTarget,
    accessToken: string,
    recipientId: string,
    replyText: string,
  ): Promise<string> {
    const res = await fetch(
      `${X_API_BASE}/dm_conversations/with/${encodeURIComponent(recipientId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: replyText }),
      },
    );
    const data = await parseXJson<{ data?: { dm_event_id?: string } }>(
      res,
      'xReplyDm',
    );
    return data.data?.dm_event_id || '';
  }
}

export const xAdapter = new XChannelAdapter();
