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
    const rawType = typeof req.query.type === 'string' ? req.query.type : 'all';
    const type =
      rawType === 'message' || rawType === 'comment' ? rawType : 'all';
    const search =
      typeof req.query.search === 'string' ? req.query.search : undefined;
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 25);

    const result = await listInteractionLogs(req.tenant!.id, {
      workspaceId,
      channelId,
      type,
      search,
      page,
      limit,
    });
    sendApiSuccess(
      req,
      res,
      serializeInteractionLogs(result.logs, {
        counts: result.counts,
        pagination: result.pagination,
      }),
    );
  } catch (err) {
    sendControllerError(res, err, 'Failed to load interaction logs');
  }
}
