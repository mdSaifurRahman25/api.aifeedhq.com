export type SocialPlatform =
  | 'facebook'
  | 'instagram'
  | 'linkedin'
  | 'pinterest'
  | 'x'
  | 'tiktok';

export type ChannelPostType =
  | 'Text'
  | 'Image'
  | 'Carousel'
  | 'Reel'
  | 'Story'
  | 'Long_Video';

export interface ChannelPublishPayload {
  postType: ChannelPostType;
  topic: string;
  caption: string;
  mediaPath: string;
  mediaUrl: string;
  mediaUrls?: string[];
  scheduledTime: Date;
}

export interface ChannelPublishResult {
  remotePostId: string;
  finalStatus: 'Scheduled' | 'Published';
  queuedStory?: boolean;
}

export interface ChannelPostCommentResult {
  remoteCommentId: string;
  skipped?: boolean;
  reason?: string;
}

export interface ChannelCredentialsCheckResult {
  valid: boolean;
  externalAccountId: string;
  displayName: string;
}

export interface ChannelTarget {
  id: string;
  platform: SocialPlatform;
  externalAccountId: string;
  displayName: string;
}

/**
 * Unified adapter interface implemented by every `SocialChannel` platform.
 */
export interface SocialChannelAdapter {
  readonly platform: SocialPlatform;
  readonly supportedPostTypes: ReadonlySet<ChannelPostType>;

  validateCredentials(
    externalAccountId: string,
    accessToken: string,
  ): Promise<ChannelCredentialsCheckResult>;

  publishPost(
    channel: ChannelTarget,
    accessToken: string,
    payload: ChannelPublishPayload,
  ): Promise<ChannelPublishResult>;

  publishStoryLive(
    channel: ChannelTarget,
    accessToken: string,
    mediaPath: string,
    mediaUrl?: string,
  ): Promise<ChannelPublishResult>;

  fetchPostCaption(remotePostId: string, accessToken: string): Promise<string>;

  replyToComment(
    channel: ChannelTarget,
    accessToken: string,
    commentId: string,
    replyText: string,
  ): Promise<string>;

  commentOnPost(
    channel: ChannelTarget,
    accessToken: string,
    remotePostId: string,
    commentText: string,
  ): Promise<ChannelPostCommentResult>;

  replyToMessage(
    channel: ChannelTarget,
    accessToken: string,
    recipientId: string,
    replyText: string,
  ): Promise<string>;
}
