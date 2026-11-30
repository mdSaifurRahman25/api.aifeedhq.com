import { fromNodeHeaders } from 'better-auth/node';
import { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { auth, authBaseUrl } from '../core/auth.js';

export interface AuthenticatedUser {
  id: string;
  email?: string;
  name?: string;
}

export interface AuthContext {
  authType: 'jwt' | 'session';
  user: AuthenticatedUser;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
      rawBody?: Buffer;
    }
  }
}

const jwks = createRemoteJWKSet(new URL(`${authBaseUrl}/api/auth/jwks`));

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return null;
  }
  return header.slice('Bearer '.length).trim() || null;
}

function looksLikeJwt(token: string): boolean {
  return token.split('.').length === 3;
}

/**
 * Verifies incoming requests using either a Better Auth JWT (via JWKS)
 * or a Better Auth session (cookie or bearer session token).
 */
export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const bearerToken = extractBearerToken(req);

    if (bearerToken && looksLikeJwt(bearerToken)) {
      const { payload } = await jwtVerify(bearerToken, jwks, {
        issuer: authBaseUrl,
        audience: authBaseUrl,
      });

      if (!payload.sub) {
        res.status(401).json({ error: 'Invalid JWT subject' });
        return;
      }

      req.auth = {
        authType: 'jwt',
        user: {
          id: payload.sub,
          email: typeof payload.email === 'string' ? payload.email : undefined,
          name: typeof payload.name === 'string' ? payload.name : undefined,
        },
      };
      next();
      return;
    }

    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });

    if (!session) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    req.auth = {
      authType: 'session',
      user: {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name,
      },
    };
    next();
  } catch {
    res.status(401).json({ error: 'Unauthorized' });
  }
}
