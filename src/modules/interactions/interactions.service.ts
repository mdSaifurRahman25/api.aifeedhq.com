import { InteractionLog } from './interactions.model.js';

export async function listInteractionLogs(
  tenantId: string,
  workspaceId?: string,
  channelId?: string,
) {
  const filter: Record<string, unknown> = { tenantId };
  if (workspaceId && workspaceId.trim()) {
    filter.workspaceId = workspaceId.trim();
  }
  if (channelId && channelId.trim()) {
    filter.channelId = channelId.trim();
  }
  return InteractionLog.find(filter).sort({ timestamp: -1 }).limit(50).lean();
}
