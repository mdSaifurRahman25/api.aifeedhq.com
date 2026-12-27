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

function getGraphVersion(): string {
  return process.env.META_GRAPH_API_VERSION?.trim() || 'v21.0';
}

function graphBaseUrl(): string {
  return `https://graph.facebook.com/${getGraphVersion()}`;
}

async function parseIgResponse<T>(res: Response, action: string): Promise<T> {
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new MetaApiError(`${action} returned non-JSON response (${res.status})`, 502);
  }

  if (!res.ok || json.error) {
    const errObj = json.error as { message?: string; code?: number } | undefined;
    const msg = errObj?.message || `Instagram Graph API ${action} failed (${res.status})`;
    const status = res.status >= 400 ? res.status : errObj?.code === 190 ? 401 : 502;
    throw new MetaApiError(msg, status);
  }

  return json as T;
}

function assertPublicMediaUrl(url: string, format: string): string {
  const trimmed = url.trim();
  if (!trimmed) {
    throw new AppError(
      `Instagram ${format} publishing requires a public media URL`,
      400,
      'VALIDATION_ERROR',
    );
  }
  return trimmed;
}

async function createMediaContainer(
  igUserId: string,
  accessToken: string,
  params: Record<string, string>,
): Promise<string> {
  const body = new URLSearchParams({
    ...params,
    access_token: accessToken,
  });
  const res = await fetch(`${graphBaseUrl()}/${encodeURIComponent(igUserId)}/media`, {
    method: 'POST',
    body,
  });
  const data = await parseIgResponse<{ id: string }>(res, 'igCreateContainer');
  return data.id;
}

async function publishMediaContainer(
  igUserId: string,
  accessToken: string,
  creationId: string,
): Promise<string> {
  const body = new URLSearchParams({
    creation_id: creationId,
    access_token: accessToken,
  });
  const res = await fetch(
    `${graphBaseUrl()}/${encodeURIComponent(igUserId)}/media_publish`,
    {
      method: 'POST',
      body,
    },
  );
  const data = await parseIgResponse<{ id: string }>(res, 'igMediaPublish');
  return data.id;
}

/**
 * Instagram Business Account adapter powered by Meta Instagram Graph API.
 * Supports Image, Carousel, Reel, and Story formats, plus Comment & IG DM replies.
 */
export class InstagramChannelAdapter implements SocialChannelAdapter {
  readonly platform = 'instagram' as const;
  readonly supportedPostTypes: ReadonlySet<ChannelPostType> = new Set([
    'Image',
    'Carousel',
    'Reel',
    'Story',
  ]);

  async validateCredentials(
    externalAccountId: string,
    accessToken: string,
  ): Promise<ChannelCredentialsCheckResult> {
    if (!externalAccountId.trim() || !accessToken.trim()) {
      throw new AppError(
        'Instagram Business Account ID and Access Token are required',
        400,
        'VALIDATION_ERROR',
      );
    }

    const url = `${graphBaseUrl()}/${encodeURIComponent(
      externalAccountId.trim(),
    )}?fields=id,username,name&access_token=${encodeURIComponent(accessToken.trim())}`;

    const res = await fetch(url);
    const data = await parseIgResponse<{
      id: string;
      username?: string;
      name?: string;
    }>(res, 'igValidateCredentials');

    return {
      valid: true,
      externalAccountId: data.id,
      displayName: data.username ? `@${data.username}` : data.name || data.id,
    };
  }

  async publishPost(
    channel: ChannelTarget,
    accessToken: string,
    payload: ChannelPublishPayload,
  ): Promise<ChannelPublishResult> {
    if (!this.supportedPostTypes.has(payload.postType)) {
      throw new AppError(
        `Instagram channel does not support post type "${payload.postType}"`,
        400,
        'VALIDATION_ERROR',
      );
    }

    // Hold Stories & future scheduled posts in internal queue if >2 minutes in future
    // (Instagram Graph API publishes containers immediately on media_publish).
    if (
      payload.postType === 'Story' &&
      payload.scheduledTime.getTime() > Date.now() + 2 * 60 * 1000
    ) {
      return {
        remotePostId: 'story_queue',
        finalStatus: 'Scheduled',
        queuedStory: true,
      };
    }

    if (payload.postType === 'Image') {
      const imageUrl = assertPublicMediaUrl(payload.mediaUrl, 'Image');
      const containerId = await createMediaContainer(
        channel.externalAccountId,
        accessToken,
        {
          image_url: imageUrl,
          caption: payload.caption,
        },
      );
      const publishedId = await publishMediaContainer(
        channel.externalAccountId,
        accessToken,
        containerId,
      );
      return { remotePostId: publishedId, finalStatus: 'Published' };
    }

    if (payload.postType === 'Carousel') {
      const urls = (payload.mediaUrls && payload.mediaUrls.length > 0
        ? payload.mediaUrls
        : [payload.mediaUrl]
      ).filter(Boolean);

      if (urls.length < 2) {
        // Gracefully publish single-image container if only 1 URL provided
        const imageUrl = assertPublicMediaUrl(urls[0] || '', 'Carousel');
        const containerId = await createMediaContainer(
          channel.externalAccountId,
          accessToken,
          { image_url: imageUrl, caption: payload.caption },
        );
        const publishedId = await publishMediaContainer(
          channel.externalAccountId,
          accessToken,
          containerId,
        );
        return { remotePostId: publishedId, finalStatus: 'Published' };
      }

      const childIds: string[] = [];
      for (const itemUrl of urls.slice(0, 10)) {
        const isVideo = itemUrl.toLowerCase().endsWith('.mp4');
        const childId = await createMediaContainer(
          channel.externalAccountId,
          accessToken,
          {
            is_carousel_item: 'true',
            ...(isVideo
              ? { media_type: 'VIDEO', video_url: itemUrl }
              : { image_url: itemUrl }),
          },
        );
        childIds.push(childId);
      }

      const carouselContainerId = await createMediaContainer(
        channel.externalAccountId,
        accessToken,
        {
          media_type: 'CAROUSEL',
          children: childIds.join(','),
          caption: payload.caption,
        },
      );
      const publishedId = await publishMediaContainer(
        channel.externalAccountId,
        accessToken,
        carouselContainerId,
      );
      return { remotePostId: publishedId, finalStatus: 'Published' };
    }

    if (payload.postType === 'Reel') {
      const videoUrl = assertPublicMediaUrl(payload.mediaUrl, 'Reel');
      const containerId = await createMediaContainer(
        channel.externalAccountId,
        accessToken,
        {
          media_type: 'REELS',
          video_url: videoUrl,
          caption: payload.caption,
        },
      );
      const publishedId = await publishMediaContainer(
        channel.externalAccountId,
        accessToken,
        containerId,
      );
      return { remotePostId: publishedId, finalStatus: 'Published' };
    }

    // Story (immediate publish)
    return this.publishStoryLive(
      channel,
      accessToken,
      payload.mediaPath,
      payload.mediaUrl,
    );
  }

  async publishStoryLive(
    channel: ChannelTarget,
    accessToken: string,
    mediaPath: string,
    mediaUrl = '',
  ): Promise<ChannelPublishResult> {
    const publicUrl = assertPublicMediaUrl(mediaUrl, 'Story');
    const isVideo =
      publicUrl.toLowerCase().endsWith('.mp4') ||
      mediaPath.toLowerCase().endsWith('.mp4');

    const containerId = await createMediaContainer(
      channel.externalAccountId,
      accessToken,
      {
        media_type: 'STORIES',
        ...(isVideo ? { video_url: publicUrl } : { image_url: publicUrl }),
      },
    );
    const publishedId = await publishMediaContainer(
      channel.externalAccountId,
      accessToken,
      containerId,
    );
    return { remotePostId: publishedId, finalStatus: 'Published' };
  }

  async fetchPostCaption(remotePostId: string, accessToken: string): Promise<string> {
    if (!remotePostId || !accessToken) return '';
    try {
      const url = `${graphBaseUrl()}/${encodeURIComponent(
        remotePostId,
      )}?fields=caption&access_token=${encodeURIComponent(accessToken)}`;
      const res = await fetch(url);
      const data = await parseIgResponse<{ caption?: string }>(res, 'igFetchCaption');
      return data.caption || '';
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
    const res = await fetch(
      `${graphBaseUrl()}/${encodeURIComponent(commentId)}/replies`,
      {
        method: 'POST',
        body: new URLSearchParams({
          message: replyText,
          access_token: accessToken,
        }),
      },
    );
    const data = await parseIgResponse<{ id: string }>(res, 'igReplyToComment');
    return data.id;
  }

  async commentOnPost(
    _channel: ChannelTarget,
    accessToken: string,
    remotePostId: string,
    commentText: string,
  ) {
    const res = await fetch(
      `${graphBaseUrl()}/${encodeURIComponent(remotePostId)}/comments`,
      {
        method: 'POST',
        body: new URLSearchParams({
          message: commentText,
          access_token: accessToken,
        }),
      },
    );
    const data = await parseIgResponse<{ id: string }>(res, 'igCommentOnPost');
    return { remoteCommentId: data.id };
  }

  async replyToMessage(
    channel: ChannelTarget,
    accessToken: string,
    recipientId: string,
    replyText: string,
  ): Promise<string> {
    const res = await fetch(
      `${graphBaseUrl()}/${encodeURIComponent(channel.externalAccountId)}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: { id: recipientId },
          message: { text: replyText },
          access_token: accessToken,
        }),
      },
    );
    const data = await parseIgResponse<{ message_id?: string; id?: string }>(
      res,
      'igReplyToMessage',
    );
    return data.message_id || data.id || '';
  }
}

export const instagramAdapter = new InstagramChannelAdapter();
