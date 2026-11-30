import { Response } from 'express';

export type ApiErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'QUOTA_EXCEEDED'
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

/**
 * Resolves status code & message from known domain/app errors without leaking internals.
 */
export function getErrorStatusAndMessage(
  err: unknown,
  fallbackMessage: string,
  defaultStatus = 500,
): { statusCode: number; message: string } {
  if (err instanceof AppError) {
    return { statusCode: err.statusCode, message: err.message };
  }
  if (
    err instanceof Error &&
    'statusCode' in err &&
    typeof (err as { statusCode?: unknown }).statusCode === 'number'
  ) {
    return {
      statusCode: (err as { statusCode: number }).statusCode,
      message: err.message,
    };
  }
  return {
    statusCode: defaultStatus,
    message: err instanceof Error ? err.message : fallbackMessage,
  };
}

/**
 * Sends a consistent error response compatible with existing frontend clients.
 */
export function sendControllerError(
  res: Response,
  err: unknown,
  fallbackMessage: string,
  defaultStatus = 500,
): void {
  const { statusCode, message } = getErrorStatusAndMessage(
    err,
    fallbackMessage,
    defaultStatus,
  );
  res.status(statusCode).json({ error: message });
}
