import { getSocialChannelAdapter } from '../../channels/registry.js';
import { SocialPlatform } from '../../channels/types.js';
import { claimDistributedKeyOnce } from '../../config/redis.js';
import { reserveReplyQuota } from '../billing/quota.service.js';
import { ISocialChannel, SocialChannel } from '../channels/channels.model.js';
import {
  getDecryptedChannelToken,
  markChannelTokenExpiredIfAuthError,
  syncLegacyFacebookChannelFromWorkspace,
} from '../channels/channels.service.js';
import {
  generateCommentReply,
  generateInboxReply,
} from '../content/textGenerator.service.js';
import { MessengerConversation } from '../interactions/conversation.model.js';
import { InteractionLog } from '../interactions/interactions.model.js';
import { PostLog } from '../posts/posts.model.js';
import { isTenantActive } from '../posts/posts.service.js';
import { IWorkspaceConfig, WorkspaceConfig } from '../workspaces/workspaces.model.js';
import {
  hasConfiguredWorkspaceAiBrain,
  resolveWorkspaceBrainContent,
} from '../workspaces/workspaces.service.js';

export interface MetaWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        // Facebook feed comment fields
        item?: string;
        verb?: string;
        comment_id?: string;
        post_id?: string;
        message?: string;
        from?: { id?: string; name?: string; username?: string };
        // Instagram comments fields
        id?: string;
        text?: string;
        media?: { id?: string };
      };
    }>;
    messaging?: Array<{
      sender?: { id?: string };
      recipient?: { id?: string };
      message?: { mid?: string; text?: string; is_echo?: boolean };
    }>;
  }>;
}

export async function verifyMetaWebhookSubscribeToken(token: string): Promise<boolean> {
  const envVerifyToken = process.env.META_WEBHOOK_VERIFY_TOKEN?.trim();
  if (envVerifyToken && token === envVerifyToken) {
    return true;
  }
  const [matchesChannel, matchesWorkspace] = await Promise.all([
    SocialChannel.exists({ webhookVerifyToken: token }),
    WorkspaceConfig.exists({ webhookVerifyToken: token }),
  ]);
  return Boolean(matchesChannel || matchesWorkspace);
}

async function resolveChannelAndWorkspace(
  platform: SocialPlatform,
  externalAccountId: string,
): Promise<{ channel: ISocialChannel; workspace: IWorkspaceConfig } | null> {
  if (!externalAccountId) return null;

  let channel: ISocialChannel | null = await SocialChannel.findOne({
    platform,
    externalAccountId,
    status: { $ne: 'disconnected' },
  });

  if (!channel && platform === 'facebook') {
    const legacyWs = await WorkspaceConfig.findOne({ fbPageId: externalAccountId });
    if (legacyWs) {
      channel = await syncLegacyFacebookChannelFromWorkspace(legacyWs);
    }
  }

  if (!channel) return null;
  const workspace = await WorkspaceConfig.findById(channel.workspaceId);
  if (!workspace) return null;

  return { channel, workspace };
}

async function claimWebhookEventOnce(
  platform: SocialPlatform,
  externalEventId: string,
): Promise<boolean> {
  if (!externalEventId) return true;
  const cacheKey = `webhook:seen:${platform}:${externalEventId}`;
  const claimedInMemoryOrRedis = await claimDistributedKeyOnce(cacheKey, 3600);
  if (!claimedInMemoryOrRedis) {
    return false;
  }
  const seenInDb = await InteractionLog.exists({ platform, externalEventId });
  return !seenInDb;
}

async function recordInteraction(params: {
  channel: ISocialChannel;
  workspace: IWorkspaceConfig;
  type: 'comment' | 'message';
  externalEventId: string;
  senderId: string;
  senderName: string;
  postId: string;
  userText: string;
  aiReplyText: string;
  fbReplyId?: string;
  timestamp?: Date;
}): Promise<void> {
  await InteractionLog.create({
    tenantId: params.channel.tenantId,
    userId: params.workspace.userId,
    workspaceId: params.workspace._id.toString(),
    channelId: params.channel._id.toString(),
    platform: params.channel.platform,
    externalEventId: params.externalEventId,
    fbPageId: params.channel.externalAccountId,
    type: params.type,
    senderId: params.senderId || 'unknown',
    senderName: params.senderName,
    postId: params.postId,
    userText: params.userText,
    aiReplyText: params.aiReplyText,
    fbReplyId: params.fbReplyId || '',
    timestamp: params.timestamp || new Date(),
  });
}

async function handleNormalizedCommentEvent(params: {
  channel: ISocialChannel;
  workspace: IWorkspaceConfig;
  commentId: string;
  postId: string;
  commentText: string;
  senderId: string;
  senderName: string;
}): Promise<void> {
  const { channel, workspace } = params;
  if (!channel.autoCommentReplyEnabled) {
    console.info(`[webhook:${channel.platform}] Skipped comment: autoCommentReplyEnabled=false for channel=${channel.externalAccountId}`);
    return;
  }
  if (!params.commentId || !params.commentText) return;

  // Mandatory loop protection BEFORE touching Redis/AI/quota
  if (params.senderId && params.senderId === channel.externalAccountId) {
    console.info(`[webhook:${channel.platform}] Ignored self-comment from page=${channel.externalAccountId}`);
    return;
  }

  const isFresh = await claimWebhookEventOnce(channel.platform, params.commentId);
  if (!isFresh) {
    return;
  }

  const accessToken = getDecryptedChannelToken(channel);
  const hasBrain = hasConfiguredWorkspaceAiBrain(workspace);

  if (!accessToken || !hasBrain) {
    const reason = !accessToken
      ? 'Missing decrypted channel access token'
      : 'Write your AI Brain instructions in Channels & Settings';
    console.warn(`[webhook:${channel.platform}] Comment skipped for channel=${channel.externalAccountId}: ${reason}`);
    await recordInteraction({
      channel,
      workspace,
      type: 'comment',
      externalEventId: params.commentId,
      senderId: params.senderId,
      senderName: params.senderName,
      postId: params.postId,
      userText: params.commentText,
      aiReplyText: `[AUTO_REPLY_SKIPPED: ${reason}]`,
    });
    return;
  }

  if (channel.tenantId) {
    const quota = await reserveReplyQuota(channel.tenantId);
    if (!quota.reserved) {
      await recordInteraction({
        channel,
        workspace,
        type: 'comment',
        externalEventId: params.commentId,
        senderId: params.senderId,
        senderName: params.senderName,
        postId: params.postId,
        userText: params.commentText,
        aiReplyText: '[QUOTA_EXCEEDED: Auto-reply skipped]',
      });
      return;
    }
  }

  const adapter = getSocialChannelAdapter(channel.platform);
  try {
    const [brain, postCaption] = await Promise.all([
      resolveWorkspaceBrainContent(workspace, { tenantId: channel.tenantId }),
      adapter.fetchPostCaption(params.postId, accessToken),
    ]);

    const aiReply = await generateCommentReply({
      brainContent: brain.content,
      postCaption,
      commentText: params.commentText,
      commenterName: params.senderName,
    });

    let remoteReplyId = '';
    try {
      remoteReplyId = await adapter.replyToComment(
        {
          id: channel._id.toString(),
          platform: channel.platform,
          externalAccountId: channel.externalAccountId,
          displayName: channel.displayName,
        },
        accessToken,
        params.commentId,
        aiReply,
      );
    } catch (err) {
      await markChannelTokenExpiredIfAuthError(channel._id.toString(), err);
      throw err;
    }

    await recordInteraction({
      channel,
      workspace,
      type: 'comment',
      externalEventId: params.commentId,
      senderId: params.senderId,
      senderName: params.senderName,
      postId: params.postId,
      userText: params.commentText,
      aiReplyText: aiReply,
      fbReplyId: remoteReplyId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await recordInteraction({
      channel,
      workspace,
      type: 'comment',
      externalEventId: params.commentId,
      senderId: params.senderId,
      senderName: params.senderName,
      postId: params.postId,
      userText: params.commentText,
      aiReplyText: `[AUTO_REPLY_ERROR: ${msg}]`,
    });
    throw err;
  }
}

async function handleNormalizedMessagingEvent(params: {
  channel: ISocialChannel;
  workspace: IWorkspaceConfig;
  senderId: string;
  userText: string;
  messageId: string;
  isEcho?: boolean;
}): Promise<void> {
  const { channel, workspace } = params;
  if (!channel.autoInboxReplyEnabled) return;
  if (params.isEcho) return;
  if (!params.senderId || !params.userText) return;

  // Mandatory loop protection BEFORE touching Redis/AI/quota
  if (params.senderId === channel.externalAccountId) {
    return;
  }

  const isFresh = await claimWebhookEventOnce(channel.platform, params.messageId);
  if (!isFresh) {
    return;
  }

  const accessToken = getDecryptedChannelToken(channel);
  const hasBrain = hasConfiguredWorkspaceAiBrain(workspace);

  if (!accessToken || !hasBrain) {
    const reason = !accessToken
      ? 'Missing decrypted channel access token'
      : 'Write your AI Brain instructions in Channels & Settings';
    console.warn(`[webhook:${channel.platform}] DM skipped for channel=${channel.externalAccountId}: ${reason}`);
    await recordInteraction({
      channel,
      workspace,
      type: 'message',
      externalEventId: params.messageId,
      senderId: params.senderId,
      senderName: '',
      postId: '',
      userText: params.userText,
      aiReplyText: `[AUTO_REPLY_SKIPPED: ${reason}]`,
    });
    return;
  }

  if (channel.tenantId) {
    const quota = await reserveReplyQuota(channel.tenantId);
    if (!quota.reserved) {
      await recordInteraction({
        channel,
        workspace,
        type: 'message',
        externalEventId: params.messageId,
        senderId: params.senderId,
        senderName: '',
        postId: '',
        userText: params.userText,
        aiReplyText: '[QUOTA_EXCEEDED: Auto-reply skipped]',
      });
      return;
    }
  }

  const existingConversation = await MessengerConversation.findOne({
    userId: workspace.userId,
    pageId: channel.externalAccountId,
    senderId: params.senderId,
  });

  const history = (existingConversation?.messages || []).map((turn) => ({
    role: turn.role,
    content: turn.content,
  }));

  try {
    const brain = await resolveWorkspaceBrainContent(workspace, {
      tenantId: channel.tenantId,
    });
    const aiReply = await generateInboxReply({
      brainContent: brain.content,
      history,
      userMessage: params.userText,
    });

    const adapter = getSocialChannelAdapter(channel.platform);
    let remoteReplyId = '';
    try {
      remoteReplyId = await adapter.replyToMessage(
        {
          id: channel._id.toString(),
          platform: channel.platform,
          externalAccountId: channel.externalAccountId,
          displayName: channel.displayName,
        },
        accessToken,
        params.senderId,
        aiReply,
      );
    } catch (err) {
      await markChannelTokenExpiredIfAuthError(channel._id.toString(), err);
      throw err;
    }

    const now = new Date();
    await MessengerConversation.findOneAndUpdate(
      {
        userId: workspace.userId,
        pageId: channel.externalAccountId,
        senderId: params.senderId,
      },
      {
        $set: {
          tenantId: channel.tenantId,
          channelId: channel._id.toString(),
          platform: channel.platform,
        },
        $push: {
          messages: {
            $each: [
              { role: 'user', content: params.userText, timestamp: now },
              { role: 'assistant', content: aiReply, timestamp: now },
            ],
            $slice: -30,
          },
        },
        $setOnInsert: {
          userId: workspace.userId,
          pageId: channel.externalAccountId,
          senderId: params.senderId,
        },
      },
      { upsert: true },
    );

    await recordInteraction({
      channel,
      workspace,
      type: 'message',
      externalEventId: params.messageId,
      senderId: params.senderId,
      senderName: '',
      postId: '',
      userText: params.userText,
      aiReplyText: aiReply,
      fbReplyId: remoteReplyId,
      timestamp: now,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await recordInteraction({
      channel,
      workspace,
      type: 'message',
      externalEventId: params.messageId,
      senderId: params.senderId,
      senderName: '',
      postId: '',
      userText: params.userText,
      aiReplyText: `[AUTO_REPLY_ERROR: ${msg}]`,
    });
    throw err;
  }
}

/**
 * Processes incoming Meta `facebook` (`page`) and `instagram` webhooks via `SocialChannel` adapters.
 */
export async function processMetaSocialWebhook(
  platformHint: SocialPlatform,
  payload: MetaWebhookPayload,
): Promise<void> {
  if (!Array.isArray(payload.entry)) {
    return;
  }

  const resolvedPlatform: SocialPlatform =
    payload.object === 'instagram'
      ? 'instagram'
      : payload.object === 'page'
        ? 'facebook'
        : platformHint;

  if (resolvedPlatform !== 'facebook' && resolvedPlatform !== 'instagram') {
    return;
  }

  for (const entry of payload.entry) {
    const accountId = entry.id || '';
    const found = await resolveChannelAndWorkspace(resolvedPlatform, accountId);
    if (!found) {
      console.warn(
        `[webhook:${resolvedPlatform}] No connected channel/workspace found for externalAccountId=${accountId}`,
      );
      continue;
    }
    const { channel, workspace } = found;

    if (!(await isTenantActive(channel.tenantId))) {
      console.warn(`[webhook:${resolvedPlatform}] Ignored event for suspended tenant=${channel.tenantId}`);
      continue;
    }

    for (const change of entry.changes || []) {
      const val = change.value;
      if (!val) continue;

      if (resolvedPlatform === 'facebook' && change.field === 'feed') {
        if (val.item !== 'comment' || val.verb !== 'add') continue;
        try {
          await handleNormalizedCommentEvent({
            channel,
            workspace,
            commentId: val.comment_id || '',
            postId: val.post_id || '',
            commentText: val.message || '',
            senderId: val.from?.id || '',
            senderName: val.from?.name || '',
          });
        } catch (err) {
          console.error('[webhook:facebook] Comment auto-reply error:', err);
        }
      } else if (resolvedPlatform === 'instagram' && change.field === 'comments') {
        try {
          await handleNormalizedCommentEvent({
            channel,
            workspace,
            commentId: val.id || val.comment_id || '',
            postId: val.media?.id || val.post_id || '',
            commentText: val.text || val.message || '',
            senderId: val.from?.id || '',
            senderName: val.from?.username || val.from?.name || '',
          });
        } catch (err) {
          console.error('[webhook:instagram] Comment auto-reply error:', err);
        }
      }
    }

    for (const messagingEvent of entry.messaging || []) {
      try {
        await handleNormalizedMessagingEvent({
          channel,
          workspace,
          senderId: messagingEvent.sender?.id || '',
          userText: messagingEvent.message?.text?.trim() || '',
          messageId: messagingEvent.message?.mid || '',
          isEcho: messagingEvent.message?.is_echo,
        });
      } catch (err) {
        console.error(`[webhook:${resolvedPlatform}] DM auto-reply error:`, err);
      }
    }
  }
}

export async function processFacebookWebhook(payload: MetaWebhookPayload): Promise<void> {
  return processMetaSocialWebhook('facebook', payload);
}

export interface TikTokWebhookPayload {
  client_key?: string;
  event?: string;
  create_time?: number;
  user_openid?: string;
  content?: string | Record<string, unknown>;
}

/**
 * Processes verified TikTok Content Posting webhook status callbacks idempotently.
 */
export async function processTikTokWebhook(payload: TikTokWebhookPayload): Promise<void> {
  const eventType = String(payload.event || '').trim();
  let parsedContent: Record<string, unknown> = {};
  if (typeof payload.content === 'string') {
    try {
      parsedContent = JSON.parse(payload.content) as Record<string, unknown>;
    } catch {
      parsedContent = {};
    }
  } else if (payload.content && typeof payload.content === 'object') {
    parsedContent = payload.content;
  }

  const publishId =
    typeof parsedContent.publish_id === 'string' ? parsedContent.publish_id.trim() : '';
  const eventKey = publishId
    ? `${eventType}:${publishId}`
    : `${eventType}:${payload.create_time || Date.now()}`;

  if (!(await claimDistributedKeyOnce(`webhook:seen:tiktok:${eventKey}`, 3600))) {
    return;
  }

  if (!publishId) {
    return;
  }

  const post = await PostLog.findOne({
    platform: 'tiktok',
    fbPostId: publishId,
  });
  if (!post) {
    return;
  }

  if (
    eventType === 'post.publish.complete' ||
    eventType === 'post.publish.publicly_available'
  ) {
    post.status = 'Published';
    if (!post.publishedAt) {
      post.publishedAt = new Date();
    }
    post.errorLogs = '';
    if (typeof parsedContent.post_id === 'string' && parsedContent.post_id.trim()) {
      post.fbPostId = parsedContent.post_id.trim();
    }
    await post.save();
  } else if (eventType === 'post.publish.failed') {
    post.status = 'Failed';
    post.errorLogs =
      (typeof parsedContent.reason === 'string' && parsedContent.reason) ||
      'TikTok publishing failed via webhook callback';
    await post.save();
  }
}
