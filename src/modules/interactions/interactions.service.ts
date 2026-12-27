import { resolveZonedDateRange } from '../../core/timezone.js';
import { InteractionLog } from './interactions.model.js';

export interface ListInteractionLogsOptions {
  workspaceId?: string;
  channelId?: string;
  type?: 'all' | 'message' | 'comment';
  search?: string;
  datePreset?: string;
  date?: string;
  dateFrom?: string;
  dateTo?: string;
  timeZone?: string;
  page?: number;
  limit?: number;
}

export async function listInteractionLogs(
  tenantId: string,
  options: ListInteractionLogsOptions = {},
) {
  const baseFilter: Record<string, unknown> = { tenantId };
  if (options.workspaceId?.trim()) {
    baseFilter.workspaceId = options.workspaceId.trim();
  }
  if (options.channelId?.trim()) {
    baseFilter.channelId = options.channelId.trim();
  }

  const dateRange = resolveZonedDateRange({
    preset: options.datePreset,
    date: options.date,
    dateFrom: options.dateFrom,
    dateTo: options.dateTo,
    timeZone: options.timeZone,
  });
  if (dateRange && (dateRange.start || dateRange.end)) {
    const tsCond: Record<string, Date> = {};
    if (dateRange.start) tsCond.$gte = dateRange.start;
    if (dateRange.end) tsCond.$lt = dateRange.end;
    baseFilter.timestamp = tsCond;
  }

  const queryFilter: Record<string, unknown> = { ...baseFilter };
  if (options.type === 'message' || options.type === 'comment') {
    queryFilter.type = options.type;
  }
  const cleanSearch = options.search?.trim();
  if (cleanSearch) {
    const escaped = cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    queryFilter.$or = [
      { senderName: { $regex: escaped, $options: 'i' } },
      { senderId: { $regex: escaped, $options: 'i' } },
      { userText: { $regex: escaped, $options: 'i' } },
      { aiReplyText: { $regex: escaped, $options: 'i' } },
    ];
  }

  const safePage = Math.max(1, Math.round(options.page || 1));
  const safeLimit = Math.min(100, Math.max(1, Math.round(options.limit || 25)));

  const [logs, totalCount, typeFacets] = await Promise.all([
    InteractionLog.find(queryFilter)
      .sort({ timestamp: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .lean(),
    InteractionLog.countDocuments(queryFilter),
    InteractionLog.aggregate<{ _id: string; count: number }>([
      { $match: baseFilter },
      { $group: { _id: '$type', count: { $sum: 1 } } },
    ]),
  ]);

  const counts = { all: 0, message: 0, comment: 0 };
  for (const row of typeFacets) {
    counts.all += row.count;
    if (row._id === 'message') counts.message = row.count;
    else if (row._id === 'comment') counts.comment = row.count;
  }

  return {
    logs,
    counts,
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / safeLimit)),
    },
  };
}
