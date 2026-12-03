import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../../core/errors.js';
import { acquireDistributedLock, releaseDistributedLock } from '../../core/locks.js';
import {
  deleteMediaFromObjectStorage,
  getUploadsRootDir,
  isObjectStorageConfigured,
  resolveManagedMediaLocalPath,
} from '../../core/storage.js';
import { PlatformRole } from '../../core/userLookup.js';
import { PostLog } from '../posts/posts.model.js';
import { AuditLog } from './auditLog.model.js';
import { getActiveMediaRetentionPolicy } from './platformSettings.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const ORPHAN_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CLEANUP_LOCK_KEY = 'lock:media:cleanup';

export interface FolderUsageStats {
  count: number;
  bytes: number;
}

export interface MediaStorageSummary {
  storageProvider: 'r2' | 'local';
  policy: {
    publishedMediaRetentionDays: number;
    failedMediaRetentionDays: number;
  };
  diskUsage: {
    totalBytes: number;
    imagesBytes: number;
    imagesCount: number;
    videosBytes: number;
    videosCount: number;
    storiesBytes: number;
    storiesCount: number;
    voicesBytes: number;
    voicesCount: number;
  };
  posts: {
    eligiblePublishedCount: number;
    eligibleFailedCount: number;
    totalPublishedWithMediaCount: number;
    totalFailedWithMediaCount: number;
    activeScheduledWithMediaCount: number;
  };
}

export interface MediaCleanupResult {
  ignoreAgeLimit: boolean;
  policy: {
    publishedMediaRetentionDays: number;
    failedMediaRetentionDays: number;
  };
  purgedPublishedPosts: number;
  purgedFailedPosts: number;
  deletedFilesCount: number;
  deletedOrphanFilesCount: number;
  deletedTempDirsCount: number;
  freedBytes: number;
  ranAt: string;
}

async function scanDirectoryStats(dirPath: string): Promise<FolderUsageStats> {
  let count = 0;
  let bytes = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isFile()) {
        const stat = await fs.stat(fullPath).catch(() => null);
        if (stat) {
          count += 1;
          bytes += stat.size;
        }
      } else if (entry.isDirectory()) {
        const sub = await scanDirectoryStats(fullPath);
        count += sub.count;
        bytes += sub.bytes;
      }
    }
  } catch {
    // Directory does not exist yet
  }
  return { count, bytes };
}

function nonEmptyMediaFilter() {
  return {
    $or: [
      { mediaPath: { $exists: true, $ne: '' } },
      { mediaUrl: { $exists: true, $ne: '' } },
    ],
  };
}

/**
 * Computes current hosting disk usage across `uploads/*` and counts media eligible for purge.
 */
export async function getMediaStorageSummary(): Promise<MediaStorageSummary> {
  const uploadsRoot = getUploadsRootDir();
  const policy = await getActiveMediaRetentionPolicy();
  const now = Date.now();
  const publishedCutoff = new Date(now - policy.publishedMediaRetentionDays * DAY_MS);
  const failedCutoff = new Date(now - policy.failedMediaRetentionDays * DAY_MS);

  const [
    images,
    videos,
    stories,
    voices,
    eligiblePublishedCount,
    eligibleFailedCount,
    totalPublishedWithMediaCount,
    totalFailedWithMediaCount,
    activeScheduledWithMediaCount,
  ] = await Promise.all([
    scanDirectoryStats(path.join(uploadsRoot, 'images')),
    scanDirectoryStats(path.join(uploadsRoot, 'videos')),
    scanDirectoryStats(path.join(uploadsRoot, 'stories')),
    scanDirectoryStats(path.join(uploadsRoot, 'voices')),
    PostLog.countDocuments({
      status: 'Published',
      updatedAt: { $lte: publishedCutoff },
      ...nonEmptyMediaFilter(),
    }),
    PostLog.countDocuments({
      status: 'Failed',
      updatedAt: { $lte: failedCutoff },
      ...nonEmptyMediaFilter(),
    }),
    PostLog.countDocuments({
      status: 'Published',
      ...nonEmptyMediaFilter(),
    }),
    PostLog.countDocuments({
      status: 'Failed',
      ...nonEmptyMediaFilter(),
    }),
    PostLog.countDocuments({
      status: { $in: ['Pending', 'QUEUED', 'Processing', 'Scheduled'] },
      ...nonEmptyMediaFilter(),
    }),
  ]);

  return {
    storageProvider: isObjectStorageConfigured() ? 'r2' : 'local',
    policy,
    diskUsage: {
      totalBytes: images.bytes + videos.bytes + stories.bytes + voices.bytes,
      imagesBytes: images.bytes,
      imagesCount: images.count,
      videosBytes: videos.bytes,
      videosCount: videos.count,
      storiesBytes: stories.bytes,
      storiesCount: stories.count,
      voicesBytes: voices.bytes,
      voicesCount: voices.count,
    },
    posts: {
      eligiblePublishedCount,
      eligibleFailedCount,
      totalPublishedWithMediaCount,
      totalFailedWithMediaCount,
      activeScheduledWithMediaCount,
    },
  };
}

async function cleanupOrphanTempDirectories(maxAgeMs: number): Promise<{
  deletedCount: number;
  freedBytes: number;
}> {
  let deletedCount = 0;
  let freedBytes = 0;
  const tmpRoot = os.tmpdir();
  const cutoffMs = Date.now() - maxAgeMs;

  try {
    const entries = await fs.readdir(tmpRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('aifeedhq-')) {
        continue;
      }
      const dirPath = path.join(tmpRoot, entry.name);
      const stat = await fs.stat(dirPath).catch(() => null);
      if (!stat || stat.mtimeMs > cutoffMs) {
        continue;
      }
      const usage = await scanDirectoryStats(dirPath);
      await fs.rm(dirPath, { recursive: true, force: true });
      deletedCount += 1;
      freedBytes += usage.bytes;
    }
  } catch {
    // Ignore tmpdir scan issues
  }

  return { deletedCount, freedBytes };
}

async function cleanupOrphanUploadFiles(params: {
  protectedLocalPaths: Set<string>;
  maxAgeMs: number;
}): Promise<{ deletedCount: number; freedBytes: number }> {
  let deletedCount = 0;
  let freedBytes = 0;
  const uploadsRoot = getUploadsRootDir();
  const cutoffMs = Date.now() - params.maxAgeMs;

  for (const subdir of ['images', 'videos', 'stories'] as const) {
    const dirPath = path.join(uploadsRoot, subdir);
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const fullPath = path.resolve(dirPath, entry.name);
        if (params.protectedLocalPaths.has(fullPath)) continue;
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat || stat.mtimeMs > cutoffMs) continue;
        await fs.rm(fullPath, { force: true });
        deletedCount += 1;
        freedBytes += stat.size;
      }
    } catch {
      // Subdirectory may not exist
    }
  }

  return { deletedCount, freedBytes };
}

/**
 * Permanently purges expired `Published` and `Failed` media assets without keeping shadow copies.
 * Never removes `uploads/voices` brand voice samples or media used by active/scheduled posts.
 */
export async function runMediaRetentionCleanup(options: {
  ignoreAgeLimit?: boolean;
  tenantId?: string;
  actorUserId?: string;
  actorRole?: PlatformRole;
  ip?: string;
  throwOnLockConflict?: boolean;
} = {}): Promise<MediaCleanupResult> {
  const lockOwner = `cleanup-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const acquired = await acquireDistributedLock(CLEANUP_LOCK_KEY, lockOwner, 120);
  if (!acquired) {
    if (options.throwOnLockConflict) {
      throw new AppError(
        'Media cleanup is already running on another worker.',
        409,
        'CONFLICT',
      );
    }
    const policy = await getActiveMediaRetentionPolicy();
    return {
      ignoreAgeLimit: Boolean(options.ignoreAgeLimit),
      policy,
      purgedPublishedPosts: 0,
      purgedFailedPosts: 0,
      deletedFilesCount: 0,
      deletedOrphanFilesCount: 0,
      deletedTempDirsCount: 0,
      freedBytes: 0,
      ranAt: new Date().toISOString(),
    };
  }

  try {
    const ignoreAgeLimit = Boolean(options.ignoreAgeLimit);
    const policy = await getActiveMediaRetentionPolicy();
    const now = new Date();
    const publishedCutoff = new Date(
      now.getTime() - policy.publishedMediaRetentionDays * DAY_MS,
    );
    const failedCutoff = new Date(
      now.getTime() - policy.failedMediaRetentionDays * DAY_MS,
    );

    const tenantScope: Record<string, unknown> = options.tenantId?.trim()
      ? { tenantId: options.tenantId.trim() }
      : {};
    const eligibleQuery: Record<string, unknown> = ignoreAgeLimit
      ? {
          ...tenantScope,
          status: { $in: ['Published', 'Failed'] },
          ...nonEmptyMediaFilter(),
        }
      : {
          ...tenantScope,
          $and: [
            nonEmptyMediaFilter(),
            {
              $or: [
                {
                  status: 'Published',
                  updatedAt: { $lte: publishedCutoff },
                },
                {
                  status: 'Failed',
                  updatedAt: { $lte: failedCutoff },
                },
              ],
            },
          ],
        };

    const eligiblePosts = await PostLog.find(eligibleQuery)
      .select('_id status mediaPath mediaUrl')
      .lean<
        Array<{
          _id: { toString(): string };
          status: string;
          mediaPath?: string;
          mediaUrl?: string;
        }>
      >();

    const eligibleIds = eligiblePosts.map((p) => p._id);

    // Protect any file/URL still referenced by active, scheduled, or non-expired posts.
    const remainingQuery: Record<string, unknown> = {
      ...(eligibleIds.length > 0 ? { _id: { $nin: eligibleIds } } : {}),
      ...nonEmptyMediaFilter(),
    };
    const remainingPosts = await PostLog.find(remainingQuery)
      .select('mediaPath mediaUrl')
      .lean<Array<{ mediaPath?: string; mediaUrl?: string }>>();

    const protectedLocalPaths = new Set<string>();
    const protectedUrls = new Set<string>();
    for (const p of remainingPosts) {
      const local = resolveManagedMediaLocalPath(p.mediaPath, p.mediaUrl);
      if (local) protectedLocalPaths.add(local);
      if (p.mediaUrl?.trim()) protectedUrls.add(p.mediaUrl.trim());
    }

    let purgedPublishedPosts = 0;
    let purgedFailedPosts = 0;
    let deletedFilesCount = 0;
    let freedBytes = 0;
    const purgedPostIds: string[] = [];

    for (const post of eligiblePosts) {
      const localPath = resolveManagedMediaLocalPath(post.mediaPath, post.mediaUrl);
      const cleanUrl = post.mediaUrl?.trim() || '';
      const isSharedFile =
        (localPath && protectedLocalPaths.has(localPath)) ||
        (cleanUrl && protectedUrls.has(cleanUrl));

      if (!isSharedFile) {
        const res = await deleteMediaFromObjectStorage({
          filePath: post.mediaPath,
          mediaUrl: post.mediaUrl,
        });
        if (res.deletedLocal || res.deletedRemote) {
          deletedFilesCount += 1;
          freedBytes += res.freedBytes;
        }
      }

      purgedPostIds.push(post._id.toString());
      if (post.status === 'Published') purgedPublishedPosts += 1;
      else if (post.status === 'Failed') purgedFailedPosts += 1;
    }

    if (purgedPostIds.length > 0) {
      await PostLog.updateMany(
        { _id: { $in: purgedPostIds } },
        {
          $set: {
            mediaPath: '',
            mediaUrl: '',
            mediaPurgedAt: now,
          },
        },
      );
    }

    const orphanUploadMaxAgeMs = ignoreAgeLimit
      ? 60 * 60 * 1000
      : Math.min(policy.publishedMediaRetentionDays, policy.failedMediaRetentionDays) * DAY_MS;

    const [orphanUploads, orphanTemps] = await Promise.all([
      cleanupOrphanUploadFiles({
        protectedLocalPaths,
        maxAgeMs: orphanUploadMaxAgeMs,
      }),
      cleanupOrphanTempDirectories(ignoreAgeLimit ? 60 * 60 * 1000 : ORPHAN_TEMP_MAX_AGE_MS),
    ]);

    freedBytes += orphanUploads.freedBytes + orphanTemps.freedBytes;

    const result: MediaCleanupResult = {
      ignoreAgeLimit,
      policy,
      purgedPublishedPosts,
      purgedFailedPosts,
      deletedFilesCount,
      deletedOrphanFilesCount: orphanUploads.deletedCount,
      deletedTempDirsCount: orphanTemps.deletedCount,
      freedBytes,
      ranAt: now.toISOString(),
    };

    if (options.actorUserId && options.actorRole) {
      await AuditLog.create({
        actorUserId: options.actorUserId,
        actorRole: options.actorRole,
        tenantId: '',
        action: 'MEDIA_CLEANUP_RUN',
        targetType: 'Storage',
        targetId: result.ignoreAgeLimit ? 'all_terminal' : 'retention_policy',
        metadata: result as unknown as Record<string, unknown>,
        ip: options.ip || '',
      });
    }

    return result;
  } finally {
    await releaseDistributedLock(CLEANUP_LOCK_KEY, lockOwner);
  }
}
