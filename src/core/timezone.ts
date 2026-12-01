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
