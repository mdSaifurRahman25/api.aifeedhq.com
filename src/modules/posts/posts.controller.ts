import { Request, Response } from 'express';
import { sendControllerError } from '../../core/errors.js';
import { listPostLogs, triggerManualPostSync } from './posts.service.js';
import { serializePostLogs, serializeSyncSummary } from './posts.view.js';

export async function syncPostsHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as { workspaceId?: string; syncAll?: boolean };
    const queryWorkspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;

    const summary = await triggerManualPostSync({
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId || queryWorkspaceId,
      syncAll: body.syncAll,
    });

    res.json(serializeSyncSummary(summary));
  } catch (err) {
    sendControllerError(res, err, 'Post sync failed', 400);
  }
}

export async function getPostLogsHandler(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const logs = await listPostLogs(req.auth!.user.id, workspaceId);
    res.json(serializePostLogs(logs));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load post logs');
  }
}
