import { Request, Response } from 'express';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { extractRequestTimeZone } from '../../core/timezone.js';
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
    const datePreset =
      typeof req.query.datePreset === 'string' ? req.query.datePreset : undefined;
    const date = typeof req.query.date === 'string' ? req.query.date : undefined;
    const dateFrom =
      typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined;
    const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined;
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 25);

    const result = await listInteractionLogs(req.tenant!.id, {
      workspaceId,
      channelId,
      type,
      search,
      datePreset,
      date,
      dateFrom,
      dateTo,
      timeZone: extractRequestTimeZone(req),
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
