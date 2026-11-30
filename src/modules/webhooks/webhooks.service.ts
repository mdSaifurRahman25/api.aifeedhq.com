import { decryptSecret } from '../../core/crypto.js';
import { reserveReplyQuota } from '../billing/quota.service.js';
import {
  generateCommentReply,
  generateInboxReply,
} from '../content/textGenerator.service.js';
import { getAiBrain } from '../google/brain.service.js';
import { MessengerConversation } from '../interactions/conversation.model.js';
import { InteractionLog } from '../interactions/interactions.model.js';
import {
  fetchPostCaption,
  replyToComment,
  sendMessengerMessage,
} from '../posts/metaPublisher.service.js';
import { isTenantActive } from '../posts/posts.service.js';
import { IWorkspaceConfig, WorkspaceConfig } from '../workspaces/workspaces.model.js';

export interface MetaWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        item?: string;
        verb?: string;
        comment_id?: string;
        post_id?: string;
        message?: string;
        from?: { id?: string; name?: string };
      };
    }>;
    messaging?: Array<{
      sender?: { id?: string };
      recipient?: { id?: string };
      message?: { mid?: string; text?: string; is_echo?: boolean };
    }>;
  }>;
}

export async function verifyFacebookSubscribeToken(token: string): Promise<boolean> {
  const envVerifyToken = process.env.META_WEBHOOK_VERIFY_TOKEN?.trim();
  if (envVerifyToken && token === envVerifyToken) {
    return true;
  }
  return Boolean(await WorkspaceConfig.exists({ webhookVerifyToken: token }));
}

async function resolveWorkspaceByPageId(
  pageId: string,
): Promise<IWorkspaceConfig | null> {
  if (!pageId) return null;
  return WorkspaceConfig.findOne({ fbPageId: pageId });
}

async function handleCommentEvent(
  workspace: IWorkspaceConfig,
  value: NonNullable<
    NonNullable<NonNullable<MetaWebhookPayload['entry']>[number]['changes']>[number]['value']
  >,
): Promise<void> {
  if (!workspace.autoCommentReplyEnabled) return;
  if (value.item !== 'comment' || value.verb !== 'add') return;
  if (!value.comment_id || !value.message) return;

  // Prevent infinite auto-reply loops by ignoring comments authored by the connected Page.
  if (value.from?.id && value.from.id === workspace.fbPageId) {
    return;
  }

  const accessToken = decryptSecret(workspace.fbPageAccessToken);
  const docId =
    workspace.googleDocBrainId?.trim() ||
    process.env.DEFAULT_GOOGLE_DOC_BRAIN_ID?.trim() ||
    '';

  if (!accessToken || !docId) {
    return;
  }

  if (workspace.tenantId) {
    const quota = await reserveReplyQuota(workspace.tenantId);
    if (!quota.reserved) {
      await InteractionLog.create({
        tenantId: workspace.tenantId,
        userId: workspace.userId,
        workspaceId: workspace._id.toString(),
        fbPageId: workspace.fbPageId,
        type: 'comment',
        senderId: value.from?.id || 'unknown',
        senderName: value.from?.name || '',
        postId: value.post_id || '',
        userText: value.message,
        aiReplyText: '[QUOTA_EXCEEDED: Auto-reply skipped]',
        fbReplyId: '',
        timestamp: new Date(),
      });
      return;
    }
  }

  const [brain, postCaption] = await Promise.all([
    getAiBrain(docId, { tenantId: workspace.tenantId }),
    fetchPostCaption(value.post_id || '', accessToken),
  ]);

  const aiReply = await generateCommentReply({
    brainContent: brain.content,
    postCaption,
    commentText: value.message,
    commenterName: value.from?.name,
  });

  const fbReplyId = await replyToComment(value.comment_id, aiReply, accessToken);

  await InteractionLog.create({
    tenantId: workspace.tenantId || '',
    userId: workspace.userId,
    workspaceId: workspace._id.toString(),
    fbPageId: workspace.fbPageId,
    type: 'comment',
    senderId: value.from?.id || 'unknown',
    senderName: value.from?.name || '',
    postId: value.post_id || '',
    userText: value.message,
    aiReplyText: aiReply,
    fbReplyId,
    timestamp: new Date(),
  });
}

async function handleMessagingEvent(
  workspace: IWorkspaceConfig,
  event: NonNullable<
    NonNullable<MetaWebhookPayload['entry']>[number]['messaging']
  >[number],
): Promise<void> {
  if (!workspace.autoInboxReplyEnabled) return;
  if (event.message?.is_echo) return;

  const senderId = event.sender?.id;
  const userText = event.message?.text?.trim();
  if (!senderId || !userText || senderId === workspace.fbPageId) {
    return;
  }

  const accessToken = decryptSecret(workspace.fbPageAccessToken);
  const docId =
    workspace.googleDocBrainId?.trim() ||
    process.env.DEFAULT_GOOGLE_DOC_BRAIN_ID?.trim() ||
    '';

  if (!accessToken || !docId) {
    return;
  }

  if (workspace.tenantId) {
    const quota = await reserveReplyQuota(workspace.tenantId);
    if (!quota.reserved) {
      await InteractionLog.create({
        tenantId: workspace.tenantId,
        userId: workspace.userId,
        workspaceId: workspace._id.toString(),
        fbPageId: workspace.fbPageId,
        type: 'message',
        senderId,
        senderName: '',
        postId: '',
        userText,
        aiReplyText: '[QUOTA_EXCEEDED: Auto-reply skipped]',
        fbReplyId: '',
        timestamp: new Date(),
      });
      return;
    }
  }

  const existingConversation = await MessengerConversation.findOne({
    userId: workspace.userId,
    pageId: workspace.fbPageId,
    senderId,
  });

  const history = (existingConversation?.messages || []).map((turn) => ({
    role: turn.role,
    content: turn.content,
  }));

  const brain = await getAiBrain(docId, { tenantId: workspace.tenantId });
  const aiReply = await generateInboxReply({
    brainContent: brain.content,
    history,
    userMessage: userText,
  });

  const fbReplyId = await sendMessengerMessage(
    workspace.fbPageId,
    senderId,
    aiReply,
    accessToken,
  );

  const now = new Date();
  await MessengerConversation.findOneAndUpdate(
    { userId: workspace.userId, pageId: workspace.fbPageId, senderId },
    {
      $set: { tenantId: workspace.tenantId || '' },
      $push: {
        messages: {
          $each: [
            { role: 'user', content: userText, timestamp: now },
            { role: 'assistant', content: aiReply, timestamp: now },
          ],
          $slice: -30,
        },
      },
      $setOnInsert: {
        userId: workspace.userId,
        pageId: workspace.fbPageId,
        senderId,
      },
    },
    { upsert: true },
  );

  await InteractionLog.create({
    tenantId: workspace.tenantId || '',
    userId: workspace.userId,
    workspaceId: workspace._id.toString(),
    fbPageId: workspace.fbPageId,
    type: 'message',
    senderId,
    senderName: '',
    postId: '',
    userText,
    aiReplyText: aiReply,
    fbReplyId,
    timestamp: now,
  });
}

/**
 * Processes incoming Meta `feed` (comment) and `messages` (Messenger DM) webhook entries.
 */
export async function processFacebookWebhook(payload: MetaWebhookPayload): Promise<void> {
  if (payload.object !== 'page' || !Array.isArray(payload.entry)) {
    return;
  }

  for (const entry of payload.entry) {
    const pageId = entry.id || '';
    const workspace = await resolveWorkspaceByPageId(pageId);
    if (!workspace || !(await isTenantActive(workspace.tenantId))) {
      continue;
    }

    for (const change of entry.changes || []) {
      if (change.field === 'feed' && change.value) {
        try {
          await handleCommentEvent(workspace, change.value);
        } catch (err) {
          console.error('[webhook] Comment auto-reply error:', err);
        }
      }
    }

    for (const messagingEvent of entry.messaging || []) {
      try {
        await handleMessagingEvent(workspace, messagingEvent);
      } catch (err) {
        console.error('[webhook] Messenger auto-reply error:', err);
      }
    }
  }
}
