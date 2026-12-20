import { SyncSummary } from './posts.service.js';

function sanitizePostLogRecord(item: unknown, includeTelemetry: boolean): unknown {
  if (includeTelemetry || !item || typeof item !== 'object') {
    return item;
  }
  const obj =
    typeof (item as { toObject?: () => Record<string, unknown> }).toObject === 'function'
      ? (item as { toObject: () => Record<string, unknown> }).toObject()
      : { ...(item as Record<string, unknown>) };
  delete obj.usedTextModel;
  delete obj.usedImageModel;
  delete obj.usedTtsProvider;
  delete obj.usedTtsVoice;
  delete obj.generationCostUsd;
  delete obj.costIsEstimated;
  return obj;
}

export function serializeSyncSummary(summary: SyncSummary) {
  return { summary };
}

export function serializePostJob(job: unknown, includeTelemetry = false) {
  return sanitizePostLogRecord(job, includeTelemetry);
}

export function serializePostLogs(logs: unknown[], includeTelemetry = false) {
  return {
    logs: logs.map((item) => sanitizePostLogRecord(item, includeTelemetry)),
  };
}
