import { NextFunction, Request, Response } from 'express';
import { consumeRateLimit } from '../config/redis.js';
import { AppError, sendControllerError } from '../core/errors.js';

/**
 * Per-tenant (or per-IP fallback) Redis rate limiter returning `429 RATE_LIMITED`.
 */
export function rateLimitByTenant(options: {
  keyPrefix: string;
  limit: number;
  windowSeconds: number;
}) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const scopeId = req.tenant?.id || req.auth?.user?.id || req.ip || 'anonymous';
      const key = `rl:${options.keyPrefix}:${scopeId}`;
      const result = await consumeRateLimit(key, options.limit, options.windowSeconds);

      res.setHeader('X-RateLimit-Limit', String(options.limit));
      res.setHeader('X-RateLimit-Remaining', String(result.remaining));

      if (!result.allowed) {
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
        sendControllerError(
          res,
          new AppError(
            `Rate limit exceeded. Retry after ${result.retryAfterSeconds}s.`,
            429,
            'RATE_LIMITED',
            { retryAfterSeconds: result.retryAfterSeconds },
          ),
          'Too many requests',
          429,
        );
        return;
      }

      next();
    } catch {
      // Fail open on rate limiter errors
      next();
    }
  };
}
