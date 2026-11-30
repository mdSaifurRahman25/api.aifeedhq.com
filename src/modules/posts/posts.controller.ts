import { Request, Response } from 'express';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { listPostLogs, triggerManualPostSync } from './posts.service.js';
import { serializePostLogs, serializeSyncSummary } from './posts.view.js';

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
