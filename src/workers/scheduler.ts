import crypto from 'node:crypto';
import os from 'node:os';
import cron, { ScheduledTask } from 'node-cron';
import { runMediaRetentionCleanup } from '../modules/admin/mediaCleanup.service.js';
import { SocialChannel } from '../modules/channels/channels.model.js';
import {
  drainDuePostJobs,
  isTenantActive,
  processQueuedStoriesForWorkspace,
  syncWorkspacePosts,
} from '../modules/posts/posts.service.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const WORKER_INSTANCE_ID = `${os.hostname()}-${process.pid}-${crypto
  .randomBytes(3)
  .toString('hex')}`;

let isSyncRunning = false;
let isQueueDrainRunning = false;
let mainCronTask: ScheduledTask | null = null;
let storyCronTask: ScheduledTask | null = null;
let cleanupCronTask: ScheduledTask | null = null;

/**
 * Runs scheduled Google Sheet sync across all workspaces with `autoPostEnabled` channels.
 * Protected per-workspace by Redis distributed locks so multiple workers never collide.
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
            `[worker:${WORKER_INSTANCE_ID}] Synced workspace "${workspace.name}": processed=${result.processed}, ok=${result.scheduledOrPublished}, failed=${result.failed}, stories=${result.storiesPublished}`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('already in progress')) {
          console.error(`[worker] Workspace "${workspace.name}" sync failed: ${msg}`);
        }
      }
    }
  } finally {
    isSyncRunning = false;
  }
}

async function runQueueAndStoryTick(): Promise<void> {
  if (!isQueueDrainRunning) {
    isQueueDrainRunning = true;
    try {
      const drained = await drainDuePostJobs(WORKER_INSTANCE_ID, 25);
      if (drained.claimed > 0) {
        console.log(
          `[worker:${WORKER_INSTANCE_ID}] Drained QUEUED jobs: claimed=${drained.claimed}, published=${drained.published}, failed=${drained.failed}`,
        );
      }
    } finally {
      isQueueDrainRunning = false;
    }
  }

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
 * Starts Redis-coordinated background workers for sheet sync (10m) and QUEUED job/story drain (1m).
 */
export function startSchedulerCron(options: { force?: boolean } = {}): void {
  if (!options.force && process.env.DISABLE_CRON === 'true') {
    return;
  }
  if (!mainCronTask) {
    mainCronTask = cron.schedule('*/10 * * * *', () => {
      void syncAllEnabledWorkspaces();
    });
  }
  if (!storyCronTask) {
    storyCronTask = cron.schedule('*/30 * * * * *', () => {
      void runQueueAndStoryTick();
    });
  }
  if (!cleanupCronTask) {
    cleanupCronTask = cron.schedule('0 * * * *', () => {
      void runMediaRetentionCleanup({ ignoreAgeLimit: false })
        .then((res) => {
          if (res.deletedFilesCount > 0 || res.deletedOrphanFilesCount > 0 || res.deletedTempDirsCount > 0) {
            console.log(
              `[worker:${WORKER_INSTANCE_ID}] Media cleanup: purgedPublished=${res.purgedPublishedPosts}, purgedFailed=${res.purgedFailedPosts}, deletedFiles=${res.deletedFilesCount}, orphans=${res.deletedOrphanFilesCount}, tempDirs=${res.deletedTempDirsCount}, freedBytes=${res.freedBytes}`,
            );
          }
        })
        .catch((err) => {
          console.error(
            `[worker] Media retention cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    });
  }
  console.log(
    `[worker:${WORKER_INSTANCE_ID}] Redis-coordinated scheduler active (sync: */10 * * * *, queue+stories: */30 * * * * *, media-cleanup: 0 * * * *)`,
  );
}

export function stopSchedulerCron(): void {
  mainCronTask?.stop();
  storyCronTask?.stop();
  cleanupCronTask?.stop();
  mainCronTask = null;
  storyCronTask = null;
  cleanupCronTask = null;
}
