import { fromNodeHeaders } from 'better-auth/node';
import { NextFunction, Request, Response } from 'express';
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  JSONWebKeySet,
  jwtVerify,
  JWTPayload,
} from 'jose';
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

const remoteJwks = createRemoteJWKSet(new URL(`${authBaseUrl}/api/auth/jwks`));
let cachedLocalJwks: ReturnType<typeof createLocalJWKSet> | null = null;

async function refreshLocalJwks(): Promise<ReturnType<typeof createLocalJWKSet> | null> {
  const getJwks = (
    auth.api as unknown as {
      getJwks?: () => Promise<JSONWebKeySet>;
    }
  ).getJwks;
  if (typeof getJwks !== 'function') {
    return null;
  }
  const keySet = await getJwks();
  if (!keySet || !Array.isArray(keySet.keys) || keySet.keys.length === 0) {
    return null;
  }
  cachedLocalJwks = createLocalJWKSet(keySet);
  return cachedLocalJwks;
}

async function verifyBetterAuthJwt(token: string): Promise<JWTPayload> {
  const verifyOpts = {
    issuer: authBaseUrl,
    audience: authBaseUrl,
  };

  try {
    const jwks = cachedLocalJwks || (await refreshLocalJwks());
    if (jwks) {
      try {
        const { payload } = await jwtVerify(token, jwks, verifyOpts);
        return payload;
      } catch (err) {
        // Key rotation or first-time key generation: refresh local JWKS once.
        const fresh = await refreshLocalJwks();
        if (fresh) {
          const { payload } = await jwtVerify(token, fresh, verifyOpts);
          return payload;
        }
        throw err;
      }
    }
  } catch (err) {
    // Only fall back to remote JWKS if local lookup threw before verifying signature,
    // not when a verified signature or claim check already rejected the token.
    const code = (err as { code?: string })?.code || '';
    if (code.startsWith('ERR_JWS_') || code.startsWith('ERR_JWT_')) {
      throw err;
    }
  }

  const { payload } = await jwtVerify(token, remoteJwks, verifyOpts);
  return payload;
}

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
      const payload = await verifyBetterAuthJwt(bearerToken);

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
      if (!dbUser) {
        sendControllerError(
          res,
          new AppError('User account no longer exists', 401, 'UNAUTHORIZED'),
          'Unauthorized',
          401,
        );
        return;
      }

      req.auth = {
        authType: 'jwt',
        user: {
          id: dbUser.id,
          email: dbUser.email,
          name: dbUser.name,
          emailVerified: dbUser.emailVerified,
          platformRole: dbUser.platformRole,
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
