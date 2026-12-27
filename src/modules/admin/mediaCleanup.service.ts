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
import { ITalkingCharacter, UserProfile } from '../profile/profile.model.js';
import { WorkspaceConfig } from '../workspaces/workspaces.model.js';
import { AuditLog } from './auditLog.model.js';
import { getActiveMediaRetentionPolicy } from './platformSettings.service.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ORPHAN_TEMP_MAX_AGE_MS = 24 * HOUR_MS;
const CLEANUP_LOCK_KEY = 'lock:media:cleanup';
const VIDEO_EXT_REGEX = /\.(mp4|mov|webm)(?:$|[?#])/i;

export interface FolderUsageStats {
  count: number;
  bytes: number;
}

export interface MediaStorageSummary {
  storageProvider: 'r2' | 'local';
  policy: {
    publishedVideoRetentionHours: number;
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
    eligiblePublishedVideoCount: number;
    eligiblePublishedImageCount: number;
    eligibleFailedCount: number;
    totalPublishedWithMediaCount: number;
    totalFailedWithMediaCount: number;
    activeScheduledWithMediaCount: number;
  };
}

export interface MediaCleanupResult {
  ignoreAgeLimit: boolean;
  policy: {
    publishedVideoRetentionHours: number;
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

function buildPublishedVideoMatch(): Record<string, unknown> {
  return {
    $or: [
      { postType: { $in: ['Reel', 'Long_Video'] } },
      {
        postType: 'Story',
        $or: [
          { mediaUrl: { $regex: VIDEO_EXT_REGEX } },
          { mediaPath: { $regex: VIDEO_EXT_REGEX } },
        ],
      },
    ],
  };
}

function buildPublishedExpiredClause(
  videoCutoff: Date,
  imageCutoff: Date,
): Record<string, unknown> {
  return {
    status: 'Published',
    $or: [
      {
        $and: [buildPublishedVideoMatch(), { updatedAt: { $lte: videoCutoff } }],
      },
      {
        $and: [{ $nor: [buildPublishedVideoMatch()] }, { updatedAt: { $lte: imageCutoff } }],
      },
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
  const publishedVideoCutoff = new Date(
    now - policy.publishedVideoRetentionHours * HOUR_MS,
  );
  const publishedImageCutoff = new Date(
    now - policy.publishedMediaRetentionDays * DAY_MS,
  );
  const failedCutoff = new Date(now - policy.failedMediaRetentionDays * DAY_MS);

  const [
    images,
    videos,
    stories,
    voices,
    eligiblePublishedVideoCount,
    eligiblePublishedImageCount,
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
      $and: [
        nonEmptyMediaFilter(),
        { status: 'Published', updatedAt: { $lte: publishedVideoCutoff } },
        buildPublishedVideoMatch(),
      ],
    }),
    PostLog.countDocuments({
      $and: [
        nonEmptyMediaFilter(),
        { status: 'Published', updatedAt: { $lte: publishedImageCutoff } },
        { $nor: [buildPublishedVideoMatch()] },
      ],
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
      eligiblePublishedCount: eligiblePublishedVideoCount + eligiblePublishedImageCount,
      eligiblePublishedVideoCount,
      eligiblePublishedImageCount,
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
  videoMaxAgeMs: number;
  imageMaxAgeMs: number;
}): Promise<{ deletedCount: number; freedBytes: number }> {
  let deletedCount = 0;
  let freedBytes = 0;
  const uploadsRoot = getUploadsRootDir();
  const nowMs = Date.now();

  for (const subdir of ['images', 'videos', 'stories'] as const) {
    const dirPath = path.join(uploadsRoot, subdir);
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const fullPath = path.resolve(dirPath, entry.name);
        if (params.protectedLocalPaths.has(fullPath)) continue;
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat) continue;
        const maxAgeMs =
          subdir === 'videos' || (subdir === 'stories' && VIDEO_EXT_REGEX.test(entry.name))
            ? params.videoMaxAgeMs
            : params.imageMaxAgeMs;
        if (stat.mtimeMs > nowMs - maxAgeMs) continue;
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
 * Permanently purges expired `Published` (24h videos, 7d images) and `Failed` media assets.
 * Never removes `uploads/voices`, user profile avatars, or media referenced by `Pending`/`QUEUED`/`Processing`/`Scheduled` posts.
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
    const publishedVideoCutoff = new Date(
      now.getTime() - policy.publishedVideoRetentionHours * HOUR_MS,
    );
    const publishedImageCutoff = new Date(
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
                buildPublishedExpiredClause(publishedVideoCutoff, publishedImageCutoff),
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

    // Protect any file/URL still referenced by active/scheduled/queued posts, profile avatars, or brand voices.
    const remainingQuery: Record<string, unknown> = {
      ...(eligibleIds.length > 0 ? { _id: { $nin: eligibleIds } } : {}),
      ...nonEmptyMediaFilter(),
    };
    const [remainingPosts, profilesWithMedia, workspacesWithVoice] = await Promise.all([
      PostLog.find(remainingQuery)
        .select('mediaPath mediaUrl')
        .lean<Array<{ mediaPath?: string; mediaUrl?: string }>>(),
      UserProfile.find({
        $or: [
          { avatarUrl: { $exists: true, $ne: '' } },
          { 'talkingCharacter.closedUrl': { $exists: true, $ne: '' } },
          { 'talkingCharacter.halfUrl': { $exists: true, $ne: '' } },
          { 'talkingCharacter.openUrl': { $exists: true, $ne: '' } },
          { 'talkingCharacter.closedPath': { $exists: true, $ne: '' } },
          { 'talkingCharacter.halfPath': { $exists: true, $ne: '' } },
          { 'talkingCharacter.openPath': { $exists: true, $ne: '' } },
        ],
      })
        .select(
          'avatarUrl talkingCharacter.closedUrl talkingCharacter.closedPath talkingCharacter.halfUrl talkingCharacter.halfPath talkingCharacter.openUrl talkingCharacter.openPath',
        )
        .lean<Array<{ avatarUrl?: string; talkingCharacter?: ITalkingCharacter }>>(),
      WorkspaceConfig.find({ voiceSampleUrl: { $exists: true, $ne: '' } })
        .select('voiceSampleUrl')
        .lean<Array<{ voiceSampleUrl?: string }>>(),
    ]);

    const protectedLocalPaths = new Set<string>();
    const protectedUrls = new Set<string>();
    for (const p of remainingPosts) {
      const local = resolveManagedMediaLocalPath(p.mediaPath, p.mediaUrl);
      if (local) protectedLocalPaths.add(local);
      if (p.mediaUrl?.trim()) protectedUrls.add(p.mediaUrl.trim());
    }
    for (const profile of profilesWithMedia) {
      const url = profile.avatarUrl?.trim();
      if (url) {
        protectedUrls.add(url);
        const local = resolveManagedMediaLocalPath(undefined, url);
        if (local) protectedLocalPaths.add(local);
      }
      const tc = profile.talkingCharacter;
      if (tc) {
        const poseRefs: Array<{ url?: string; path?: string }> = [
          { url: tc.closedUrl, path: tc.closedPath },
          { url: tc.halfUrl, path: tc.halfPath },
          { url: tc.openUrl, path: tc.openPath },
        ];
        for (const ref of poseRefs) {
          const cleanUrl = ref.url?.trim();
          if (cleanUrl) protectedUrls.add(cleanUrl);
          const local = resolveManagedMediaLocalPath(ref.path, ref.url);
          if (local) protectedLocalPaths.add(local);
        }
      }
    }
    for (const ws of workspacesWithVoice) {
      const url = ws.voiceSampleUrl?.trim();
      if (!url) continue;
      protectedUrls.add(url);
      const local = resolveManagedMediaLocalPath(undefined, url);
      if (local) protectedLocalPaths.add(local);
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
        { timestamps: false },
      );
    }

    const orphanVideoMaxAgeMs = ignoreAgeLimit
      ? HOUR_MS
      : policy.publishedVideoRetentionHours * HOUR_MS;
    const orphanImageMaxAgeMs = ignoreAgeLimit
      ? HOUR_MS
      : policy.publishedMediaRetentionDays * DAY_MS;

    const [orphanUploads, orphanTemps] = await Promise.all([
      cleanupOrphanUploadFiles({
        protectedLocalPaths,
        videoMaxAgeMs: orphanVideoMaxAgeMs,
        imageMaxAgeMs: orphanImageMaxAgeMs,
      }),
      cleanupOrphanTempDirectories(ignoreAgeLimit ? HOUR_MS : ORPHAN_TEMP_MAX_AGE_MS),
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
