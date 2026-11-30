import { SyncSummary } from './posts.service.js';

export function serializeSyncSummary(summary: SyncSummary) {
  return { summary };
}

export function serializePostLogs(logs: unknown[]) {
  return { logs };
}
