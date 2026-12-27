/**
 * Pure built-in IANA timezone utilities using `Intl.DateTimeFormat`.
 * Zero external dependencies — supports all global IANA zones and DST transitions.
 */

export function isValidIanaTimeZone(timeZone: string): boolean {
  const clean = timeZone.trim();
  if (!clean || clean.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimeZone(raw: unknown, fallback = 'UTC'): string {
  if (typeof raw === 'string') {
    const clean = raw.trim();
    if (isValidIanaTimeZone(clean)) {
      return clean;
    }
  }
  return isValidIanaTimeZone(fallback) ? fallback : 'UTC';
}

export function extractRequestTimeZone(req: {
  headers?: Record<string, string | string[] | undefined>;
}): string | undefined {
  const raw = req.headers?.['x-timezone'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const clean = value.trim();
  return isValidIanaTimeZone(clean) ? clean : undefined;
}

export type DateFilterPreset =
  | 'all'
  | 'today'
  | 'yesterday'
  | 'tomorrow'
  | 'last_7_days'
  | 'next_7_days'
  | 'this_month'
  | 'custom';

export interface ZonedDateRange {
  start?: Date;
  end?: Date;
}

export interface ZonedDayWindow {
  dateKey: string;
  label: string;
  start: Date;
  end: Date;
}

export function getZonedDateKey(date: Date, timeZone = 'UTC'): string {
  const safeZone = normalizeTimeZone(timeZone, 'UTC');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value || String(date.getUTCFullYear());
  const month =
    parts.find((p) => p.type === 'month')?.value ||
    String(date.getUTCMonth() + 1).padStart(2, '0');
  const day =
    parts.find((p) => p.type === 'day')?.value ||
    String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addCalendarDaysToDateKey(dateKey: string, deltaDays: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!match) return dateKey;
  const dt = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays),
  );
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate(),
  ).padStart(2, '0')}`;
}

function resolveDayStartInZone(dateKey: string, safeZone: string): Date {
  return (
    parseZonedDateTime(dateKey, '00:00', safeZone) ||
    new Date(`${dateKey}T00:00:00.000Z`)
  );
}

/**
 * Resolves a calendar preset or custom `YYYY-MM-DD` bounds into `[start, end)` UTC instants
 * aligned to the caller's IANA timezone.
 */
export function resolveZonedDateRange(params: {
  preset?: string;
  date?: string;
  dateFrom?: string;
  dateTo?: string;
  timeZone?: string;
}): ZonedDateRange | null {
  const safeZone = normalizeTimeZone(params.timeZone, 'UTC');
  const preset = (params.preset || '').trim().toLowerCase();
  const singleDate = params.date?.trim() || '';
  const dateFrom = params.dateFrom?.trim() || '';
  const dateTo = params.dateTo?.trim() || '';

  const todayKey = getZonedDateKey(new Date(), safeZone);
  const todayStart = resolveDayStartInZone(todayKey, safeZone);
  const tomorrowKey = addCalendarDaysToDateKey(todayKey, 1);
  const tomorrowStart = resolveDayStartInZone(tomorrowKey, safeZone);

  if (preset === 'today') {
    return { start: todayStart, end: tomorrowStart };
  }
  if (preset === 'yesterday') {
    const yesterdayKey = addCalendarDaysToDateKey(todayKey, -1);
    return { start: resolveDayStartInZone(yesterdayKey, safeZone), end: todayStart };
  }
  if (preset === 'tomorrow') {
    const dayAfterKey = addCalendarDaysToDateKey(todayKey, 2);
    return { start: tomorrowStart, end: resolveDayStartInZone(dayAfterKey, safeZone) };
  }
  if (preset === 'last_7_days') {
    const sixDaysAgoKey = addCalendarDaysToDateKey(todayKey, -6);
    return { start: resolveDayStartInZone(sixDaysAgoKey, safeZone), end: tomorrowStart };
  }
  if (preset === 'next_7_days') {
    const sevenDaysAheadKey = addCalendarDaysToDateKey(todayKey, 7);
    return { start: todayStart, end: resolveDayStartInZone(sevenDaysAheadKey, safeZone) };
  }
  if (preset === 'this_month') {
    const monthStartKey = `${todayKey.slice(0, 7)}-01`;
    const yr = Number(todayKey.slice(0, 4));
    const mo = Number(todayKey.slice(5, 7));
    const nextMonth = new Date(Date.UTC(yr, mo, 1));
    const nextMonthKey = `${nextMonth.getUTCFullYear()}-${String(
      nextMonth.getUTCMonth() + 1,
    ).padStart(2, '0')}-01`;
    return {
      start: resolveDayStartInZone(monthStartKey, safeZone),
      end: resolveDayStartInZone(nextMonthKey, safeZone),
    };
  }

  if (singleDate && /^\d{4}-\d{2}-\d{2}$/.test(singleDate)) {
    const start = parseZonedDateTime(singleDate, '00:00', safeZone);
    const nextKey = addCalendarDaysToDateKey(singleDate, 1);
    const end = parseZonedDateTime(nextKey, '00:00', safeZone);
    if (start && end) return { start, end };
  }

  if (preset === 'custom' || dateFrom || dateTo) {
    const start =
      dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(dateFrom)
        ? parseZonedDateTime(dateFrom, '00:00', safeZone) || undefined
        : undefined;
    const end =
      dateTo && /^\d{4}-\d{2}-\d{2}$/.test(dateTo)
        ? parseZonedDateTime(addCalendarDaysToDateKey(dateTo, 1), '00:00', safeZone) || undefined
        : undefined;
    if (start || end) {
      return { start, end };
    }
  }

  return null;
}

export function buildLast7DayWindows(timeZone = 'UTC'): ZonedDayWindow[] {
  const safeZone = normalizeTimeZone(timeZone, 'UTC');
  const todayKey = getZonedDateKey(new Date(), safeZone);
  const labelFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: safeZone,
    day: '2-digit',
    month: 'short',
  });
  const windows: ZonedDayWindow[] = [];
  for (let offset = -6; offset <= 0; offset += 1) {
    const dateKey = addCalendarDaysToDateKey(todayKey, offset);
    const nextKey = addCalendarDaysToDateKey(dateKey, 1);
    const start = resolveDayStartInZone(dateKey, safeZone);
    const end = resolveDayStartInZone(nextKey, safeZone);
    const midDay = new Date(start.getTime() + 12 * 60 * 60 * 1000);
    windows.push({
      dateKey,
      label: labelFmt.format(midDay),
      start,
      end,
    });
  }
  return windows;
}

interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function getWallPartsInZone(epochMs: number, timeZone: string): WallParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(epochMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

/**
 * Parses `YYYY-MM-DD` and 24-hour `HH:MM` inside any valid IANA `timeZone`
 * (e.g. `Asia/Dhaka`, `America/New_York`, `Europe/London`, `UTC`) and returns the exact UTC `Date`.
 */
export function parseZonedDateTime(
  dateStr: string,
  timeStr: string,
  timeZone = 'UTC',
): Date | null {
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

  // Validate calendar rollover cleanly first (rejects e.g. Feb 30, Apr 31)
  const calendarCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
  if (
    Number.isNaN(calendarCheck.getTime()) ||
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() + 1 !== month ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  const safeZone = normalizeTimeZone(timeZone, 'UTC');
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, 0);

  // Two-pass wall-clock offset convergence to handle all offsets and DST boundaries.
  const obs1 = getWallPartsInZone(targetWallMs, safeZone);
  const obs1Ms = Date.UTC(
    obs1.year,
    obs1.month - 1,
    obs1.day,
    obs1.hour,
    obs1.minute,
    obs1.second,
  );
  const guess2 = targetWallMs - (obs1Ms - targetWallMs);

  const obs2 = getWallPartsInZone(guess2, safeZone);
  const obs2Ms = Date.UTC(
    obs2.year,
    obs2.month - 1,
    obs2.day,
    obs2.hour,
    obs2.minute,
    obs2.second,
  );
  const finalMs = obs2Ms === targetWallMs ? guess2 : targetWallMs - (obs2Ms - guess2);

  return new Date(finalMs);
}

const META_SESSION_EXPIRED_RE =
  /Session has expired on [A-Za-z]+,\s*(\d{2})-([A-Za-z]{3})-(\d{2,4})\s+(\d{2}):(\d{2}):(\d{2})\s+(PST|PDT|UTC|GMT)/i;

const MONTH_ABBR: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

const META_TZ_OFFSET_MINUTES: Record<string, number> = {
  PST: -8 * 60,
  PDT: -7 * 60,
  UTC: 0,
  GMT: 0,
};

/**
 * Formats Meta's `Session has expired on ... PST/PDT` message into the user's local timezone
 * so users immediately understand the exact local expiry time and how to fix it.
 */
export function annotateMetaTokenExpiryError(
  errorMessage: string,
  userTimeZone: string,
): string {
  const safeZone = normalizeTimeZone(userTimeZone, 'UTC');
  const match = META_SESSION_EXPIRED_RE.exec(errorMessage);
  if (!match) {
    if (
      errorMessage.includes('Error validating access token') ||
      errorMessage.includes('Session has expired')
    ) {
      return `${errorMessage}\n\n[Tip (${safeZone}): Facebook access token expired. Open Settings -> Connected Social Channels and reconnect this Page via OAuth Facebook (or a non-expiring Page token).]`;
    }
    return errorMessage;
  }

  const day = Number(match[1]);
  const monthIdx = MONTH_ABBR[match[2].toLowerCase()];
  const rawYear = Number(match[3]);
  const year = rawYear < 100 ? 2000 + rawYear : rawYear;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzAbbr = match[7].toUpperCase();
  const offsetMin = META_TZ_OFFSET_MINUTES[tzAbbr] ?? 0;

  if (monthIdx === undefined) {
    return errorMessage;
  }

  const utcMs =
    Date.UTC(year, monthIdx, day, hour, minute, second) - offsetMin * 60 * 1000;
  const localFormatted = new Intl.DateTimeFormat('en-US', {
    timeZone: safeZone,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(utcMs));

  return `${errorMessage}\n\n[Local time (${safeZone}): Token expired at ${localFormatted}. Short-lived Graph API Explorer tokens expire after ~2 hours. Reconnect this Page in Settings -> Connected Social Channels via OAuth Facebook to obtain a long-lived/non-expiring Page token.]`;
}
