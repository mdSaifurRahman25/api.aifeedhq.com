import { PostStatus, PostType } from '../posts/posts.model.js';
import { getSheetsClient, GoogleConfigError } from './googleAuth.service.js';

export const SHEET_COLUMNS = [
  'Post_ID',
  'Publishing_Date',
  'Publishing_Time',
  'Post_Type',
  'Post_Topic',
  'Status',
  'Generated_Caption',
  'Media_URL',
  'FB_Post_ID',
] as const;

export type SheetColumnName = (typeof SHEET_COLUMNS)[number];

export interface SheetPostRow {
  rowIndex: number;
  postId: string;
  publishingDate: string;
  publishingTime: string;
  postType: PostType;
  postTopic: string;
  status: PostStatus;
  generatedCaption: string;
  mediaUrl: string;
  fbPostId: string;
  scheduledTime: Date | null;
}

export interface SheetRowUpdate {
  status?: PostStatus;
  generatedCaption?: string;
  mediaUrl?: string;
  fbPostId?: string;
}

const VALID_POST_TYPES = new Set<PostType>([
  'Text',
  'Image',
  'Carousel',
  'Reel',
  'Story',
  'Long_Video',
]);

const VALID_STATUSES = new Set<PostStatus>([
  'Pending',
  'Processing',
  'Scheduled',
  'Published',
  'Failed',
]);

/**
 * Parses `YYYY-MM-DD` and 24-hour `HH:MM` strictly in `Asia/Dhaka` (UTC+06:00).
 */
export function parseDhakaDateTime(dateStr: string, timeStr: string): Date | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(timeStr.trim());
  if (!dateMatch || !timeMatch) {
    return null;
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return null;
  }

  const iso = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}T${timeMatch[1]}:${timeMatch[2]}:00+06:00`;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  // Verify no calendar rollover occurred (e.g., Feb 30 -> Mar 2) in UTC+6.
  const dhakaCheck = new Date(parsed.getTime() + 6 * 60 * 60 * 1000);
  if (
    dhakaCheck.getUTCFullYear() !== year ||
    dhakaCheck.getUTCMonth() + 1 !== month ||
    dhakaCheck.getUTCDate() !== day
  ) {
    return null;
  }

  return parsed;
}

function columnIndexToLetter(index: number): string {
  let result = '';
  let n = index;
  while (n >= 0) {
    result = String.fromCharCode((n % 26) + 65) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
}

function normalizePostType(raw: string): PostType {
  const trimmed = raw.trim() as PostType;
  return VALID_POST_TYPES.has(trimmed) ? trimmed : 'Text';
}

function normalizeStatus(raw: string): PostStatus {
  const trimmed = raw.trim() as PostStatus;
  return VALID_STATUSES.has(trimmed) ? trimmed : 'Pending';
}

async function resolveSheetMeta(spreadsheetId: string, preferredTitle?: string) {
  const sheets = getSheetsClient();
  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'properties.title,sheets.properties.title',
  });

  const firstTitle = meta.data.sheets?.[0]?.properties?.title;
  const sheetTitle = preferredTitle || firstTitle || 'Sheet1';
  return {
    spreadsheetTitle: meta.data.properties?.title || spreadsheetId,
    sheetTitle,
  };
}

/**
 * Reads all non-empty rows from the target Google Sheet and maps columns to typed records.
 */
export async function getSheetRows(
  spreadsheetId: string,
  preferredSheetTitle?: string,
): Promise<{
  spreadsheetTitle: string;
  sheetTitle: string;
  headers: string[];
  rows: SheetPostRow[];
}> {
  if (!spreadsheetId.trim()) {
    throw new GoogleConfigError('Google Sheet ID is not configured.', 400);
  }

  const sheets = getSheetsClient();
  const { spreadsheetTitle, sheetTitle } = await resolveSheetMeta(
    spreadsheetId,
    preferredSheetTitle,
  );

  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${sheetTitle}!A1:Z`,
  });

  const values = response.data.values || [];
  if (values.length === 0) {
    return { spreadsheetTitle, sheetTitle, headers: [], rows: [] };
  }

  const headers = values[0].map((cell) => String(cell ?? '').trim());
  const colMap = new Map<string, number>();
  headers.forEach((header, idx) => {
    if (header) {
      colMap.set(header, idx);
    }
  });

  const getCell = (row: unknown[], col: SheetColumnName, fallbackIndex: number): string => {
    const idx = colMap.get(col) ?? fallbackIndex;
    return String(row[idx] ?? '').trim();
  };

  const rows: SheetPostRow[] = [];
  for (let i = 1; i < values.length; i += 1) {
    const rawRow = values[i];
    if (!rawRow || rawRow.every((cell) => String(cell ?? '').trim() === '')) {
      continue;
    }

    const postId = getCell(rawRow, 'Post_ID', 0);
    const publishingDate = getCell(rawRow, 'Publishing_Date', 1);
    const publishingTime = getCell(rawRow, 'Publishing_Time', 2);
    const postType = normalizePostType(getCell(rawRow, 'Post_Type', 3));
    const postTopic = getCell(rawRow, 'Post_Topic', 4);
    const status = normalizeStatus(getCell(rawRow, 'Status', 5));
    const generatedCaption = getCell(rawRow, 'Generated_Caption', 6);
    const mediaUrl = getCell(rawRow, 'Media_URL', 7);
    const fbPostId = getCell(rawRow, 'FB_Post_ID', 8);

    if (!postId && !postTopic) {
      continue;
    }

    rows.push({
      rowIndex: i + 1,
      postId,
      publishingDate,
      publishingTime,
      postType,
      postTopic,
      status,
      generatedCaption,
      mediaUrl,
      fbPostId,
      scheduledTime: parseDhakaDateTime(publishingDate, publishingTime),
    });
  }

  return { spreadsheetTitle, sheetTitle, headers, rows };
}

/**
 * Returns `Pending` rows whose `Asia/Dhaka` schedule falls within the upcoming window.
 */
export async function getUpcomingPendingRows(
  spreadsheetId: string,
  windowHours = 24,
  now = new Date(),
): Promise<SheetPostRow[]> {
  const { rows } = await getSheetRows(spreadsheetId);
  const minTime = now.getTime() - 15 * 60 * 1000;
  const maxTime = now.getTime() + windowHours * 60 * 60 * 1000;

  return rows.filter((row) => {
    if (row.status !== 'Pending' || !row.scheduledTime) {
      return false;
    }
    const ts = row.scheduledTime.getTime();
    return ts >= minTime && ts <= maxTime;
  });
}

/**
 * Updates `Status`, `Generated_Caption`, `Media_URL`, and/or `FB_Post_ID` for a specific 1-based sheet row.
 */
export async function updateSheetRow(
  spreadsheetId: string,
  rowIndex: number,
  updates: SheetRowUpdate,
  preferredSheetTitle?: string,
): Promise<void> {
  if (!spreadsheetId.trim()) {
    throw new GoogleConfigError('Google Sheet ID is not configured.', 400);
  }

  const sheets = getSheetsClient();
  const { sheetTitle, headers } = await getSheetRows(spreadsheetId, preferredSheetTitle);

  const headerIndex = new Map<string, number>();
  headers.forEach((h, idx) => {
    if (h) headerIndex.set(h, idx);
  });

  const colIndexFor = (name: SheetColumnName, fallback: number): number =>
    headerIndex.get(name) ?? fallback;

  const data: Array<{ range: string; values: string[][] }> = [];

  if (updates.status !== undefined) {
    const col = columnIndexToLetter(colIndexFor('Status', 5));
    data.push({ range: `${sheetTitle}!${col}${rowIndex}`, values: [[updates.status]] });
  }
  if (updates.generatedCaption !== undefined) {
    const col = columnIndexToLetter(colIndexFor('Generated_Caption', 6));
    data.push({
      range: `${sheetTitle}!${col}${rowIndex}`,
      values: [[updates.generatedCaption]],
    });
  }
  if (updates.mediaUrl !== undefined) {
    const col = columnIndexToLetter(colIndexFor('Media_URL', 7));
    data.push({ range: `${sheetTitle}!${col}${rowIndex}`, values: [[updates.mediaUrl]] });
  }
  if (updates.fbPostId !== undefined) {
    const col = columnIndexToLetter(colIndexFor('FB_Post_ID', 8));
    data.push({ range: `${sheetTitle}!${col}${rowIndex}`, values: [[updates.fbPostId]] });
  }

  if (data.length === 0) {
    return;
  }

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: 'USER_ENTERED',
      data,
    },
  });
}
