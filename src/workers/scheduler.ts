import cron, { ScheduledTask } from 'node-cron';
import { SocialChannel } from '../modules/channels/channels.model.js';
import {
  isTenantActive,
  processQueuedStoriesForWorkspace,
  syncWorkspacePosts,
} from '../modules/posts/posts.service.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

let isSyncRunning = false;
let mainCronTask: ScheduledTask | null = null;
let storyCronTask: ScheduledTask | null = null;

/**
 * Runs scheduled post processing across all workspaces that have `autoPostEnabled` channels.
 */
export async function syncAllEnabledWorkspaces(): Promise<void> {
  if (isSyncRunning) {
    return;
  }

  isSyncRunning = true;
  try {
    const enabledWorkspaceIds = await SocialChannel.distinct('workspaceId', {
      autoPostEnabled: true,
      status: 'connected',
    });

    const workspaces = await WorkspaceConfig.find({
      $or: [
        { _id: { $in: enabledWorkspaceIds } },
        { autoPostEnabled: true },
      ],
    });

    for (const workspace of workspaces) {
      try {
        if (!(await isTenantActive(workspace.tenantId))) {
          continue;
        }
        const result = await syncWorkspacePosts(workspace, { requireAutoPost: true });
        if (result.processed > 0 || result.storiesPublished > 0) {
          console.log(
            `[cron] Synced workspace "${workspace.name}": processed=${result.processed}, ok=${result.scheduledOrPublished}, failed=${result.failed}, stories=${result.storiesPublished}`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[cron] Workspace "${workspace.name}" sync failed: ${msg}`);
      }
    }
  } finally {
    isSyncRunning = false;
  }
}

async function publishDueStoriesAcrossWorkspaces(): Promise<void> {
  const workspaces = await WorkspaceConfig.find({});
  for (const workspace of workspaces) {
    if (!(await isTenantActive(workspace.tenantId))) continue;
    const sheetId =
      workspace.googleSheetId?.trim() ||
      process.env.DEFAULT_GOOGLE_SHEET_ID?.trim() ||
      '';
    await processQueuedStoriesForWorkspace(workspace, sheetId);
  }
}

/**
 * Starts background `node-cron` workers for scheduled posting (10m) and exact-time Stories (1m).
 */
export function startSchedulerCron(): void {
  if (process.env.DISABLE_CRON === 'true') {
    return;
  }
  if (!mainCronTask) {
    mainCronTask = cron.schedule('*/10 * * * *', () => {
      void syncAllEnabledWorkspaces();
    });
  }
  if (!storyCronTask) {
    storyCronTask = cron.schedule('* * * * *', () => {
      void publishDueStoriesAcrossWorkspaces();
    });
  }
  console.log('[cron] Scheduler workers active (sync: */10 * * * *, stories: * * * * *)');
}

export function stopSchedulerCron(): void {
  mainCronTask?.stop();
  storyCronTask?.stop();
  mainCronTask = null;
  storyCronTask = null;
}
