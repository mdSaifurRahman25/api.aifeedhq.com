import { docs_v1, google, sheets_v4 } from 'googleapis';

const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/documents.readonly',
];

export class GoogleConfigError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'GoogleConfigError';
    this.statusCode = statusCode;
  }
}

/**
 * Creates a Google Service Account JWT auth client using env credentials.
 */
export function getGoogleAuthClient() {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim();
  const rawKey = process.env.GOOGLE_PRIVATE_KEY?.trim();

  if (!email || !rawKey) {
    throw new GoogleConfigError(
      'Google Service Account credentials are not configured. Set GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY in backend/.env.',
      400,
    );
  }

  const privateKey = rawKey
    .trim()
    .replace(/^["']+/, '')
    .replace(/["']+$/, '')
    .replace(/\\n/g, '\n')
    .replace(/\r/g, '')
    .trim();

  return new google.auth.JWT({
    email,
    key: privateKey,
    scopes: GOOGLE_SCOPES,
  });
}

/**
 * Returns an authenticated Google Sheets API v4 client.
 */
export function getSheetsClient(): sheets_v4.Sheets {
  const auth = getGoogleAuthClient();
  return google.sheets({ version: 'v4', auth });
}

/**
 * Returns an authenticated Google Docs API v1 client.
 */
export function getDocsClient(): docs_v1.Docs {
  const auth = getGoogleAuthClient();
  return google.docs({ version: 'v1', auth });
}
