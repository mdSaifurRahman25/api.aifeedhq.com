import crypto from 'node:crypto';
import { Request, Response } from 'express';

export type ApiErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'QUOTA_EXCEEDED'
  | 'CREDIT_EXHAUSTED'
  | 'CONTENT_POLICY_VIOLATION'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'UPSTREAM_PROVIDER_ERROR'
  | 'INTERNAL_ERROR';

/**
 * Base application error carrying HTTP status and canonical error code.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode = 400,
    code: ApiErrorCode = 'VALIDATION_ERROR',
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function defaultCodeForStatus(statusCode: number): ApiErrorCode {
  if (statusCode === 401) return 'UNAUTHORIZED';
  if (statusCode === 402) return 'QUOTA_EXCEEDED';
  if (statusCode === 403) return 'FORBIDDEN';
  if (statusCode === 404) return 'NOT_FOUND';
  if (statusCode === 409) return 'CONFLICT';
  if (statusCode === 429) return 'RATE_LIMITED';
  if (statusCode >= 502) return 'UPSTREAM_PROVIDER_ERROR';
  if (statusCode >= 500) return 'INTERNAL_ERROR';
  return 'VALIDATION_ERROR';
}

/**
 * Resolves status code, canonical error code, message, and optional details.
 */
export function resolveErrorPayload(
  err: unknown,
  fallbackMessage: string,
  defaultStatus = 500,
): {
  statusCode: number;
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
} {
  if (err instanceof AppError) {
    return {
      statusCode: err.statusCode,
      code: err.code,
      message: err.message,
      details: err.details,
    };
  }

  if (
    err instanceof Error &&
    'statusCode' in err &&
    typeof (err as { statusCode?: unknown }).statusCode === 'number'
  ) {
    const statusCode = (err as { statusCode: number }).statusCode;
    return {
      statusCode,
      code: defaultCodeForStatus(statusCode),
      message: err.message,
    };
  }

  const message = err instanceof Error ? err.message : fallbackMessage;
  return {
    statusCode: defaultStatus,
    code: defaultCodeForStatus(defaultStatus),
    message,
  };
}

export function isV1Request(req: Request): boolean {
  return req.originalUrl.startsWith('/api/v1');
}

export function getRequestId(req?: Request): string {
  const headerId = req?.header('x-request-id')?.trim();
  if (headerId) return headerId;
  return `req_${crypto.randomBytes(8).toString('hex')}`;
}

/**
 * Sends a canonical `/api/v1` success envelope or legacy `/api/*` raw payload.
 */
export function sendApiSuccess<T>(
  req: Request,
  res: Response,
  data: T,
  statusCode = 200,
  meta?: Record<string, unknown>,
): void {
  if (isV1Request(req)) {
    res.status(statusCode).json({
      ok: true,
      data,
      ...(meta ? { meta } : {}),
    });
    return;
  }
  res.status(statusCode).json(data);
}

/**
 * Sends a canonical `/api/v1` error envelope when hit under `/api/v1/*`,
 * or legacy `{ error: string }` for `/api/*`.
 */
export function sendControllerError(
  res: Response,
  err: unknown,
  fallbackMessage: string,
  defaultStatus = 500,
): void {
  const resolved = resolveErrorPayload(err, fallbackMessage, defaultStatus);
  const req = res.req;

  if (req && isV1Request(req)) {
    const safeMessage =
      resolved.statusCode >= 500 && resolved.code === 'INTERNAL_ERROR'
        ? fallbackMessage
        : resolved.message;

    res.status(resolved.statusCode).json({
      ok: false,
      error: {
        code: resolved.code,
        message: safeMessage,
        ...(resolved.details ? { details: resolved.details } : {}),
        requestId: getRequestId(req),
      },
    });
    return;
  }

  res.status(resolved.statusCode).json({ error: resolved.message });
}
