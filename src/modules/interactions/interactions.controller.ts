import { Request, Response } from 'express';
import { sendControllerError } from '../../core/errors.js';
import { listInteractionLogs } from './interactions.service.js';
import { serializeInteractionLogs } from './interactions.view.js';

export async function getInteractionLogsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const logs = await listInteractionLogs(req.auth!.user.id, workspaceId);
    res.json(serializeInteractionLogs(logs));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load interaction logs');
  }
}
