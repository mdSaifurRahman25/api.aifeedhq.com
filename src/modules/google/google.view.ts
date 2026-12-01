import { BrainResult } from './brain.service.js';
import { SheetPostRow } from './sheets.service.js';

export function serializeBrainResponse(brain: BrainResult, refreshed?: boolean) {
  return refreshed ? { brain, refreshed: true } : { brain };
}

export function serializeSheetPreview(
  sheet: {
    spreadsheetTitle: string;
    sheetTitle: string;
    headers: string[];
    rows: SheetPostRow[];
  },
  timeZone = 'UTC',
) {
  return {
    spreadsheetTitle: sheet.spreadsheetTitle,
    sheetTitle: sheet.sheetTitle,
    timeZone,
    headers: sheet.headers,
    totalRows: sheet.rows.length,
    rows: sheet.rows.slice(0, 25),
  };
}
