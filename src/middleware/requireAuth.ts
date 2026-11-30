import { fromNodeHeaders } from 'better-auth/node';
import { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { auth, authBaseUrl } from '../core/auth.js';
import { sendControllerError, AppError } from '../core/errors.js';
import { findPlatformUserById, PlatformRole } from '../core/userLookup.js';
import { TenantRole } from '../modules/tenants/tenants.model.js';

export interface AuthenticatedUser {
  id: string;
  email?: string;
  name?: string;
  emailVerified?: boolean;
  platformRole: PlatformRole;
}

export interface AuthContext {
  authType: 'jwt' | 'session';
  user: AuthenticatedUser;
}

export interface TenantContext {
  id: string;
  name: string;
  slug: string;
  status: 'active' | 'suspended';
  role: TenantRole;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
      tenant?: TenantContext;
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
 * or a Better Auth session (cookie or bearer session token), and loads `platformRole`.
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
        sendControllerError(
          res,
          new AppError('Invalid JWT subject', 401, 'UNAUTHORIZED'),
          'Unauthorized',
          401,
        );
        return;
      }

      const dbUser = await findPlatformUserById(payload.sub);
      req.auth = {
        authType: 'jwt',
        user: {
          id: payload.sub,
          email:
            dbUser?.email ||
            (typeof payload.email === 'string' ? payload.email : undefined),
          name:
            dbUser?.name ||
            (typeof payload.name === 'string' ? payload.name : undefined),
          emailVerified: dbUser?.emailVerified ?? false,
          platformRole: dbUser?.platformRole || 'USER',
        },
      };
      next();
      return;
    }

    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });

    if (!session) {
      sendControllerError(
        res,
        new AppError('Unauthorized', 401, 'UNAUTHORIZED'),
        'Unauthorized',
        401,
      );
      return;
    }

    const dbUser = await findPlatformUserById(session.user.id);
    req.auth = {
      authType: 'session',
      user: {
        id: session.user.id,
        email: dbUser?.email || session.user.email,
        name: dbUser?.name || session.user.name,
        emailVerified:
          dbUser?.emailVerified ?? Boolean(session.user.emailVerified),
        platformRole: dbUser?.platformRole || 'USER',
      },
    };
    next();
  } catch {
    sendControllerError(
      res,
      new AppError('Unauthorized', 401, 'UNAUTHORIZED'),
      'Unauthorized',
      401,
    );
  }
}
