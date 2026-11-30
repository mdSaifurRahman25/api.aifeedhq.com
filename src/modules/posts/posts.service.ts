import { decryptSecret } from '../../core/crypto.js';
import { AppError } from '../../core/errors.js';
import { reservePostQuota } from '../billing/quota.service.js';
import { generateContentForPost } from '../content/content.service.js';
import { getAiBrain } from '../google/brain.service.js';
import { getUpcomingPendingRows, updateSheetRow } from '../google/sheets.service.js';
import { Tenant } from '../tenants/tenants.model.js';
import { IWorkspaceConfig, WorkspaceConfig } from '../workspaces/workspaces.model.js';
import { resolveTenantWorkspace } from '../workspaces/workspaces.service.js';
import { publishPostToMeta, publishStoryLive } from './metaPublisher.service.js';
import { PostLog } from './posts.model.js';

export interface SyncSummary {
  processed: number;
  scheduledOrPublished: number;
  failed: number;
  storiesPublished: number;
  details: Array<{
    postId: string;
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

export async function processQueuedStoriesForWorkspace(
  workspace: IWorkspaceConfig,
  accessToken: string,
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

  let publishedCount = 0;
  for (const story of dueStories) {
    try {
      const result = await publishStoryLive({
        pageId: workspace.fbPageId,
        accessToken,
        mediaPath: story.mediaPath,
      });
      story.status = 'Published';
      story.fbPostId = result.fbPostId;
      await story.save();

      if (googleSheetId && story.sheetRowIndex) {
        await updateSheetRow(googleSheetId, story.sheetRowIndex, {
          status: 'Published',
          fbPostId: result.fbPostId,
        });
      }
      publishedCount += 1;
    } catch (err) {
      story.status = 'Failed';
      story.errorLogs = err instanceof Error ? err.message : String(err);
      await story.save();
    }
  }

  return publishedCount;
}

/**
 * Scans upcoming `Pending` rows in the page's Google Sheet, generates content/media,
 * schedules/publishes on Facebook, and syncs statuses back to Sheets and MongoDB.
 */
export async function syncWorkspacePosts(
  workspace: IWorkspaceConfig,
): Promise<SyncSummary> {
  if (!(await isTenantActive(workspace.tenantId))) {
    throw new AppError(
      `[${workspace.name}] Organization is suspended.`,
      403,
      'FORBIDDEN',
    );
  }

  const workspaceId = workspace._id.toString();
  const googleSheetId =
    workspace.googleSheetId?.trim() ||
    process.env.DEFAULT_GOOGLE_SHEET_ID?.trim() ||
    '';
  const googleDocBrainId =
    workspace.googleDocBrainId?.trim() ||
    process.env.DEFAULT_GOOGLE_DOC_BRAIN_ID?.trim() ||
    '';
  const accessToken = decryptSecret(workspace.fbPageAccessToken);

  if (!googleSheetId || !googleDocBrainId) {
    throw new AppError(
      `[${workspace.name}] Google Sheet ID and Google Doc Brain ID must be configured before syncing.`,
      400,
      'VALIDATION_ERROR',
    );
  }
  if (!workspace.fbPageId || !accessToken) {
    throw new AppError(
      `[${workspace.name}] Facebook Page ID and Page Access Token must be configured before syncing.`,
      400,
      'VALIDATION_ERROR',
    );
  }

  const storiesPublished = await processQueuedStoriesForWorkspace(
    workspace,
    accessToken,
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

  for (const row of pendingRows) {
    summary.processed += 1;
    const postId = row.postId || `ROW-${row.rowIndex}`;
    const scheduledTime = row.scheduledTime || new Date();

    await PostLog.findOneAndUpdate(
      { workspaceId, postId },
      {
        $set: {
          tenantId: workspace.tenantId || '',
          userId: workspace.userId,
          fbPageId: workspace.fbPageId,
          sheetRowIndex: row.rowIndex,
          postType: row.postType,
          topic: row.postTopic,
          scheduledTime,
          status: 'Processing',
          errorLogs: '',
        },
        $setOnInsert: { workspaceId, postId },
      },
      { returnDocument: 'after', upsert: true },
    );

    await updateSheetRow(googleSheetId, row.rowIndex, { status: 'Processing' });

    try {
      if (workspace.tenantId) {
        await reservePostQuota(workspace.tenantId);
      }

      const generated = await generateContentForPost({
        postType: row.postType,
        topic: row.postTopic,
        brainContent: brain.content,
      });

      const published = await publishPostToMeta({
        pageId: workspace.fbPageId,
        accessToken,
        postType: row.postType,
        topic: row.postTopic,
        caption: generated.caption,
        mediaPath: generated.mediaPath,
        mediaUrl: generated.mediaUrl,
        scheduledTime,
      });

      await PostLog.findOneAndUpdate(
        { workspaceId, postId },
        {
          $set: {
            generatedContent: generated.caption,
            mediaPath: generated.mediaPath || generated.mediaUrl,
            fbPostId: published.fbPostId,
            status: published.finalStatus,
            errorLogs: '',
          },
        },
      );

      await updateSheetRow(googleSheetId, row.rowIndex, {
        status: published.finalStatus,
        generatedCaption: generated.caption,
        mediaUrl: generated.mediaUrl,
        fbPostId: published.fbPostId,
      });

      summary.scheduledOrPublished += 1;
      summary.details.push({
        postId,
        status: published.finalStatus,
        fbPostId: published.fbPostId,
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);

      await PostLog.findOneAndUpdate(
        { workspaceId, postId },
        {
          $set: {
            status: 'Failed',
            errorLogs: errorMessage,
          },
        },
      );

      await updateSheetRow(googleSheetId, row.rowIndex, { status: 'Failed' });

      summary.failed += 1;
      summary.details.push({
        postId,
        status: 'Failed',
        error: errorMessage,
      });
    }
  }

  return summary;
}

export async function triggerManualPostSync(params: {
  tenantId: string;
  workspaceId?: string;
  syncAll?: boolean;
}): Promise<SyncSummary> {
  if (params.syncAll) {
    const enabledWorkspaces = await WorkspaceConfig.find({
      tenantId: params.tenantId,
      autoPostEnabled: true,
    }).sort({ createdAt: 1 });

    if (enabledWorkspaces.length === 0) {
      throw new AppError(
        'No pages have Auto-Post enabled. Enable Auto-Post on at least one page.',
        400,
        'VALIDATION_ERROR',
      );
    }

    const combined: SyncSummary = {
      processed: 0,
      scheduledOrPublished: 0,
      failed: 0,
      storiesPublished: 0,
      details: [],
    };

    for (const ws of enabledWorkspaces) {
      const result = await syncWorkspacePosts(ws);
      combined.processed += result.processed;
      combined.scheduledOrPublished += result.scheduledOrPublished;
      combined.failed += result.failed;
      combined.storiesPublished += result.storiesPublished;
      combined.details.push(...result.details);
    }

    return combined;
  }

  const workspace = await resolveTenantWorkspace(params.tenantId, params.workspaceId);
  if (!workspace) {
    throw new AppError(
      'Workspace is not configured yet. Save Google and Facebook settings first.',
      400,
      'VALIDATION_ERROR',
    );
  }

  return syncWorkspacePosts(workspace);
}

export async function listPostLogs(tenantId: string, workspaceId?: string) {
  const filter: Record<string, unknown> = { tenantId };
  if (workspaceId && workspaceId.trim()) {
    filter.workspaceId = workspaceId.trim();
  }
  return PostLog.find(filter)
    .sort({ scheduledTime: -1, createdAt: -1 })
    .limit(50)
    .lean();
}
