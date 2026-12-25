export function serializeInteractionLogs(
  logs: unknown[],
  meta?: {
    counts?: { all: number; message: number; comment: number };
    pagination?: {
      page: number;
      limit: number;
      totalCount: number;
      totalPages: number;
    };
  },
) {
  return {
    logs,
    ...(meta?.counts ? { counts: meta.counts } : {}),
    ...(meta?.pagination ? { pagination: meta.pagination } : {}),
  };
}
