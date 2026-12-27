import { AppError } from '../core/errors.js';
import {
  fetchPostCaption as metaFetchPostCaption,
  MetaApiError,
  publishPostToMeta,
  publishStoryLive as metaPublishStoryLive,
  replyToComment as metaReplyToComment,
  sendMessengerMessage as metaSendMessengerMessage,
} from '../modules/posts/metaPublisher.service.js';
import { PostType } from '../modules/posts/posts.model.js';
import {
  ChannelCredentialsCheckResult,
  ChannelPostCommentResult,
  ChannelPostType,
  ChannelPublishPayload,
  ChannelPublishResult,
  ChannelTarget,
  SocialChannelAdapter,
} from './types.js';

function getGraphVersion(): string {
  return process.env.META_GRAPH_API_VERSION?.trim() || 'v21.0';
}

export class FacebookChannelAdapter implements SocialChannelAdapter {
  readonly platform = 'facebook' as const;
  readonly supportedPostTypes: ReadonlySet<ChannelPostType> = new Set([
    'Text',
    'Image',
    'Carousel',
    'Reel',
    'Story',
    'Long_Video',
  ]);

  async validateCredentials(
    externalAccountId: string,
    accessToken: string,
  ): Promise<ChannelCredentialsCheckResult> {
    if (!externalAccountId.trim() || !accessToken.trim()) {
      throw new AppError(
        'Facebook Page ID and Access Token are required',
        400,
        'VALIDATION_ERROR',
      );
    }

    const url = `https://graph.facebook.com/${getGraphVersion()}/${encodeURIComponent(
      externalAccountId.trim(),
    )}?fields=id,name&access_token=${encodeURIComponent(accessToken.trim())}`;

    const res = await fetch(url);
    const json = (await res.json()) as {
      id?: string;
      name?: string;
      error?: { message?: string };
    };

    if (!res.ok || json.error || !json.id) {
      throw new MetaApiError(
        json.error?.message || 'Failed to verify Facebook Page credentials',
        res.status >= 400 ? res.status : 400,
      );
    }

    return {
      valid: true,
      externalAccountId: json.id,
      displayName: json.name || externalAccountId,
    };
  }

  async publishPost(
    channel: ChannelTarget,
    accessToken: string,
    payload: ChannelPublishPayload,
  ): Promise<ChannelPublishResult> {
    if (!this.supportedPostTypes.has(payload.postType)) {
      throw new AppError(
        `Facebook channel does not support post type "${payload.postType}"`,
        400,
        'VALIDATION_ERROR',
      );
    }

    const res = await publishPostToMeta({
      pageId: channel.externalAccountId,
      accessToken,
      postType: payload.postType as PostType,
      topic: payload.topic,
      caption: payload.caption,
      mediaPath: payload.mediaPath,
      mediaUrl: payload.mediaUrl,
      mediaUrls: payload.mediaUrls,
      scheduledTime: payload.scheduledTime,
    });

    return {
      remotePostId: res.fbPostId,
      finalStatus: res.finalStatus,
      queuedStory: res.queuedStory,
    };
  }

  async publishStoryLive(
    channel: ChannelTarget,
    accessToken: string,
    mediaPath: string,
    mediaUrl?: string,
  ): Promise<ChannelPublishResult> {
    const res = await metaPublishStoryLive({
      pageId: channel.externalAccountId,
      accessToken,
      mediaPath,
      mediaUrl,
    });
    return {
      remotePostId: res.fbPostId,
      finalStatus: res.finalStatus,
    };
  }

  async fetchPostCaption(remotePostId: string, accessToken: string): Promise<string> {
    return metaFetchPostCaption(remotePostId, accessToken);
  }

  async replyToComment(
    _channel: ChannelTarget,
    accessToken: string,
    commentId: string,
    replyText: string,
  ): Promise<string> {
    return metaReplyToComment(commentId, replyText, accessToken);
  }

  async commentOnPost(
    _channel: ChannelTarget,
    accessToken: string,
    remotePostId: string,
    commentText: string,
  ): Promise<ChannelPostCommentResult> {
    const remoteCommentId = await metaReplyToComment(remotePostId, commentText, accessToken);
    return { remoteCommentId };
  }

  async replyToMessage(
    channel: ChannelTarget,
    accessToken: string,
    recipientId: string,
    replyText: string,
  ): Promise<string> {
    return metaSendMessengerMessage(
      channel.externalAccountId,
      recipientId,
      replyText,
      accessToken,
    );
  }
}

export const facebookAdapter = new FacebookChannelAdapter();
