import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { PostType } from './posts.model.js';
import {
  getDashboardMetrics,
  listPostLogs,
  scheduleInAppPost,
  triggerManualPostSync,
} from './posts.service.js';
import { serializePostLogs, serializeSyncSummary } from './posts.view.js';

const VALID_TYPES = new Set<PostType>([
  'Text',
  'Image',
  'Carousel',
  'Reel',
  'Story',
  'Long_Video',
]);

export async function schedulePostHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      channelId?: string;
      postType?: PostType;
      topic?: string;
      caption?: string;
      mediaPath?: string;
      mediaUrl?: string;
      scheduledTime?: string;
    };

    if (!body.workspaceId || !body.channelId || !body.topic?.trim()) {
      throw new AppError(
        'workspaceId, channelId, and topic are required',
        400,
        'VALIDATION_ERROR',
      );
    }

    const postType =
      body.postType && VALID_TYPES.has(body.postType) ? body.postType : 'Text';

    let scheduledTime = new Date();
    if (body.scheduledTime) {
      const parsed = new Date(body.scheduledTime);
      if (Number.isNaN(parsed.getTime())) {
        throw new AppError('Invalid scheduledTime ISO string', 400, 'VALIDATION_ERROR');
      }
      scheduledTime = parsed;
    }

    const job = await scheduleInAppPost({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId,
      channelId: body.channelId,
      postType,
      topic: body.topic,
      caption: body.caption,
      mediaPath: body.mediaPath,
      mediaUrl: body.mediaUrl,
      scheduledTime,
    });

    sendApiSuccess(req, res, { job }, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to schedule post');
  }
}

export async function syncPostsHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      channelId?: string;
      syncAll?: boolean;
    };
    const queryWorkspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const queryChannelId =
      typeof req.query.channelId === 'string' ? req.query.channelId : undefined;

    const summary = await triggerManualPostSync({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId || queryWorkspaceId,
      channelId: body.channelId || queryChannelId,
      syncAll: body.syncAll,
    });

    sendApiSuccess(req, res, serializeSyncSummary(summary));
  } catch (err) {
    sendControllerError(res, err, 'Post sync failed', 400);
  }
}

export async function getPostLogsHandler(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const channelId =
      typeof req.query.channelId === 'string' ? req.query.channelId : undefined;
    const logs = await listPostLogs(req.tenant!.id, workspaceId, channelId);
    sendApiSuccess(req, res, serializePostLogs(logs));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load post logs');
  }
}

export async function getDashboardMetricsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const metrics = await getDashboardMetrics({
      tenantId: req.tenant!.id,
      workspaceId,
    });
    sendApiSuccess(req, res, metrics);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load dashboard metrics');
  }
}
