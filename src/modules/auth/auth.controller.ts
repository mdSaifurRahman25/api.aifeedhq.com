import { Request, Response } from 'express';
import { serializeCurrentUser } from './auth.view.js';

/**
 * Returns the authenticated user's profile and auth method (`jwt` or `session`).
 */
export function getMeHandler(req: Request, res: Response): void {
  res.json(serializeCurrentUser(req.auth!));
}
