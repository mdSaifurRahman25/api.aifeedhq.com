import { getSocialChannelAdapter } from '../../channels/registry.js';
import { AppError } from '../../core/errors.js';
import { reservePostQuota } from '../billing/quota.service.js';
import { ISocialChannel, SocialChannel } from '../channels/channels.model.js';
import {
  getDecryptedChannelToken,
  markChannelTokenExpiredIfAuthError,
  syncLegacyFacebookChannelFromWorkspace,
} from '../channels/channels.service.js';
import {
  GeneratedContentOutput,
  generateContentForPost,
} from '../content/content.service.js';
import { getAiBrain } from '../google/brain.service.js';
import { getUpcomingPendingRows, updateSheetRow } from '../google/sheets.service.js';
import { Tenant } from '../tenants/tenants.model.js';
import { IWorkspaceConfig, WorkspaceConfig } from '../workspaces/workspaces.model.js';
import { resolveTenantWorkspace } from '../workspaces/workspaces.service.js';
import { PostLog } from './posts.model.js';

export interface SyncSummary {
  processed: number;
  scheduledOrPublished: number;
  failed: number;
  storiesPublished: number;
  details: Array<{
    postId: string;
    channelId?: string;
    platform?: string;
    status: string;
    fbPostId?: string;
    error?: string;
  }>;
}

export async function isTenantActive(tenantId?: string): Promise<boolean> {
  if (!tenantId) return true;
  const tenant = await Tenant.findById(tenantId).select('status').lean();
  if (!tenant) return false;
  return tenant.status === 'active';
}

/**
 * Resolves active `SocialChannel` targets for a workspace (auto-syncing legacy `fbPageId` if needed).
 */
async function resolveWorkspaceChannelsForSync(
  workspace: IWorkspaceConfig,
  options: { channelId?: string; requireAutoPost?: boolean } = {},
): Promise<ISocialChannel[]> {
  const workspaceId = workspace._id.toString();
  let channels: ISocialChannel[] = await SocialChannel.find({
    tenantId: workspace.tenantId,
    workspaceId,
    status: 'connected',
  }).sort({ createdAt: 1 });

  if (channels.length === 0 && workspace.fbPageId) {
    const synced = await syncLegacyFacebookChannelFromWorkspace(workspace);
    if (synced) channels = [synced];
  }

  if (options.channelId?.trim()) {
    channels = channels.filter((c) => c._id.toString() === options.channelId!.trim());
  } else if (options.requireAutoPost) {
    channels = channels.filter((c) => c.autoPostEnabled);
  }

  return channels;
}

export async function processQueuedStoriesForWorkspace(
  workspace: IWorkspaceConfig,
  googleSheetId: string,
): Promise<number> {
  if (!(await isTenantActive(workspace.tenantId))) {
    return 0;
  }

  const workspaceId = workspace._id.toString();
  const dueStories = await PostLog.find({
    workspaceId,
    postType: 'Story',
    status: 'Scheduled',
    fbPostId: 'story_queue',
    scheduledTime: { $lte: new Date(Date.now() + 2 * 60 * 1000) },
  });

  if (dueStories.length === 0) {
    return 0;
  }

  const channels = await resolveWorkspaceChannelsForSync(workspace);
  const channelById = new Map(channels.map((c) => [c._id.toString(), c]));
  const fallbackFb = channels.find((c) => c.platform === 'facebook');

  let publishedCount = 0;
  for (const story of dueStories) {
    const channel =
      (story.channelId ? channelById.get(story.channelId) : undefined) || fallbackFb;
    if (!channel) continue;

    const accessToken = getDecryptedChannelToken(channel);
    if (!accessToken) continue;

    try {
      const adapter = getSocialChannelAdapter(channel.platform);
      const result = await adapter.publishStoryLive(
        {
          id: channel._id.toString(),
          platform: channel.platform,
          externalAccountId: channel.externalAccountId,
          displayName: channel.displayName,
        },
        accessToken,
        story.mediaPath,
        story.mediaPath.startsWith('http') ? story.mediaPath : '',
      );
      story.status = 'Published';
      story.fbPostId = result.remotePostId;
      await story.save();

      if (googleSheetId && story.sheetRowIndex) {
        await updateSheetRow(googleSheetId, story.sheetRowIndex, {
          status: 'Published',
          fbPostId: result.remotePostId,
        });
      }
      publishedCount += 1;
    } catch (err) {
      await markChannelTokenExpiredIfAuthError(channel._id.toString(), err);
      story.status = 'Failed';
      story.errorLogs = err instanceof Error ? err.message : String(err);
      await story.save();
    }
  }

  return publishedCount;
}

/**
 * Scans upcoming `Pending` rows in the workspace's Google Sheet, generates content/media,
 * publishes via each connected `SocialChannelAdapter`, and syncs statuses back.
 */
export async function syncWorkspacePosts(
  workspace: IWorkspaceConfig,
  options: { channelId?: string; requireAutoPost?: boolean } = {},
): Promise<SyncSummary> {
  if (!(await isTenantActive(workspace.tenantId))) {
    throw new AppError(
      `[${workspace.name}] Organization is suspended.`,
      403,
      'FORBIDDEN',
    );
  }

  const googleSheetId =
    workspace.googleSheetId?.trim() ||
    process.env.DEFAULT_GOOGLE_SHEET_ID?.trim() ||
    '';
  const googleDocBrainId =
    workspace.googleDocBrainId?.trim() ||
    process.env.DEFAULT_GOOGLE_DOC_BRAIN_ID?.trim() ||
    '';

  if (!googleSheetId || !googleDocBrainId) {
    throw new AppError(
      `[${workspace.name}] Google Sheet ID and Google Doc Brain ID must be configured before syncing.`,
      400,
      'VALIDATION_ERROR',
    );
  }

  const targetChannels = await resolveWorkspaceChannelsForSync(workspace, options);
  const validChannels = targetChannels.filter((c) => Boolean(getDecryptedChannelToken(c)));
  if (validChannels.length === 0) {
    throw new AppError(
      `[${workspace.name}] No connected SocialChannel with a valid access token is enabled for syncing.`,
      400,
      'VALIDATION_ERROR',
    );
  }

  const storiesPublished = await processQueuedStoriesForWorkspace(
    workspace,
    googleSheetId,
  );

  const pendingRows = await getUpcomingPendingRows(googleSheetId, 24);
  const summary: SyncSummary = {
    processed: 0,
    scheduledOrPublished: 0,
    failed: 0,
    storiesPublished,
    details: [],
  };

  if (pendingRows.length === 0) {
    return summary;
  }

  const brain = await getAiBrain(googleDocBrainId, { tenantId: workspace.tenantId });
  const workspaceId = workspace._id.toString();

  for (const row of pendingRows) {
    const postId = row.postId || `ROW-${row.rowIndex}`;
    const scheduledTime = row.scheduledTime || new Date();

    // Filter channels that actually support this row's `Post_Type` before spending AI/quota.
    const supportedChannels = validChannels.filter((ch) =>
      getSocialChannelAdapter(ch.platform).supportedPostTypes.has(row.postType),
    );

    if (supportedChannels.length === 0) {
      summary.processed += 1;
      summary.failed += 1;
      summary.details.push({
        postId,
        status: 'Failed',
        error: `None of the connected channels support post type "${row.postType}".`,
      });
      await updateSheetRow(googleSheetId, row.rowIndex, { status: 'Failed' });
      continue;
    }

    await updateSheetRow(googleSheetId, row.rowIndex, { status: 'Processing' });

    let generated: GeneratedContentOutput | null = null;
    const remoteIds: string[] = [];
    let rowAllSucceeded = true;

    for (const channel of supportedChannels) {
      summary.processed += 1;
      const channelId = channel._id.toString();
      const accessToken = getDecryptedChannelToken(channel);
      const adapter = getSocialChannelAdapter(channel.platform);

      await PostLog.findOneAndUpdate(
        { workspaceId, channelId, postId },
        {
          $set: {
            tenantId: workspace.tenantId || '',
            userId: workspace.userId,
            platform: channel.platform,
            fbPageId: channel.externalAccountId,
            sheetRowIndex: row.rowIndex,
            postType: row.postType,
            topic: row.postTopic,
            scheduledTime,
            status: 'Processing',
            errorLogs: '',
          },
          $setOnInsert: { workspaceId, channelId, postId },
        },
        { returnDocument: 'after', upsert: true },
      );

      try {
        if (workspace.tenantId) {
          await reservePostQuota(workspace.tenantId);
        }

        if (!generated) {
          generated = await generateContentForPost({
            postType: row.postType,
            topic: row.postTopic,
            brainContent: brain.content,
          });
        }

        const published = await adapter.publishPost(
          {
            id: channelId,
            platform: channel.platform,
            externalAccountId: channel.externalAccountId,
            displayName: channel.displayName,
          },
          accessToken,
          {
            postType: row.postType,
            topic: row.postTopic,
            caption: generated.caption,
            mediaPath: generated.mediaPath,
            mediaUrl: generated.mediaUrl,
            mediaUrls: generated.mediaUrls,
            scheduledTime,
          },
        );

        await PostLog.findOneAndUpdate(
          { workspaceId, channelId, postId },
          {
            $set: {
              generatedContent: generated.caption,
              mediaPath: generated.mediaPath || generated.mediaUrl,
              fbPostId: published.remotePostId,
              status: published.finalStatus,
              errorLogs: '',
            },
          },
        );

        remoteIds.push(`${channel.platform}:${published.remotePostId}`);
        summary.scheduledOrPublished += 1;
        summary.details.push({
          postId,
          channelId,
          platform: channel.platform,
          status: published.finalStatus,
          fbPostId: published.remotePostId,
        });
      } catch (err) {
        rowAllSucceeded = false;
        await markChannelTokenExpiredIfAuthError(channelId, err);
        const errorMessage = err instanceof Error ? err.message : String(err);

        await PostLog.findOneAndUpdate(
          { workspaceId, channelId, postId },
          {
            $set: {
              status: 'Failed',
              errorLogs: errorMessage,
            },
          },
        );

        summary.failed += 1;
        summary.details.push({
          postId,
          channelId,
          platform: channel.platform,
          status: 'Failed',
          error: errorMessage,
        });
      }
    }

    await updateSheetRow(googleSheetId, row.rowIndex, {
      status: rowAllSucceeded && remoteIds.length > 0 ? 'Published' : 'Failed',
      ...(generated ? { generatedCaption: generated.caption, mediaUrl: generated.mediaUrl } : {}),
      ...(remoteIds.length > 0 ? { fbPostId: remoteIds.join(', ') } : {}),
    });
  }

  return summary;
}

export async function triggerManualPostSync(params: {
  tenantId: string;
  workspaceId?: string;
  channelId?: string;
  syncAll?: boolean;
}): Promise<SyncSummary> {
  if (params.syncAll) {
    const workspaces = await WorkspaceConfig.find({
      tenantId: params.tenantId,
    }).sort({ createdAt: 1 });

    const combined: SyncSummary = {
      processed: 0,
      scheduledOrPublished: 0,
      failed: 0,
      storiesPublished: 0,
      details: [],
    };

    let syncedAny = false;
    for (const ws of workspaces) {
      const enabledChannels = await resolveWorkspaceChannelsForSync(ws, {
        requireAutoPost: true,
      });
      if (enabledChannels.length === 0) continue;
      syncedAny = true;

      const result = await syncWorkspacePosts(ws, { requireAutoPost: true });
      combined.processed += result.processed;
      combined.scheduledOrPublished += result.scheduledOrPublished;
      combined.failed += result.failed;
      combined.storiesPublished += result.storiesPublished;
      combined.details.push(...result.details);
    }

    if (!syncedAny) {
      throw new AppError(
        'No channels have Auto-Post enabled. Enable Auto-Post on at least one SocialChannel.',
        400,
        'VALIDATION_ERROR',
      );
    }

    return combined;
  }

  const workspace = await resolveTenantWorkspace(params.tenantId, params.workspaceId);
  if (!workspace) {
    throw new AppError(
      'Workspace is not configured yet. Save Google and SocialChannel settings first.',
      400,
      'VALIDATION_ERROR',
    );
  }

  return syncWorkspacePosts(workspace, { channelId: params.channelId });
}

export async function listPostLogs(
  tenantId: string,
  workspaceId?: string,
  channelId?: string,
) {
  const filter: Record<string, unknown> = { tenantId };
  if (workspaceId && workspaceId.trim()) {
    filter.workspaceId = workspaceId.trim();
  }
  if (channelId && channelId.trim()) {
    filter.channelId = channelId.trim();
  }
  return PostLog.find(filter)
    .sort({ scheduledTime: -1, createdAt: -1 })
    .limit(50)
    .lean();
}
