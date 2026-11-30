import { Request, Response } from 'express';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { listInteractionLogs } from './interactions.service.js';
import { serializeInteractionLogs } from './interactions.view.js';

export async function getInteractionLogsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const channelId =
      typeof req.query.channelId === 'string' ? req.query.channelId : undefined;
    const logs = await listInteractionLogs(req.tenant!.id, workspaceId, channelId);
    sendApiSuccess(req, res, serializeInteractionLogs(logs));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load interaction logs');
  }
}
