import { fromNodeHeaders } from 'better-auth/node';
import { Request, Response } from 'express';
import {
  auth,
  authBaseUrl,
  isGoogleOAuthConfigured,
} from '../../core/auth.js';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { extractRequestTimeZone, normalizeTimeZone } from '../../core/timezone.js';
import { ensureUserProfile } from '../profile/profile.service.js';
import { listUserTenants } from '../tenants/tenants.service.js';
import { serializeCurrentUser } from './auth.view.js';
import {
  buildMobileOauthRedirectUrl,
  consumeMobileOauthCode,
  isAllowedMobileRedirectUri,
  storeMobileOauthCode,
} from './mobileOauth.service.js';

/**
 * Returns public sign-in provider availability (e.g. whether Google OAuth keys are set).
 */
export function getAuthProvidersHandler(req: Request, res: Response): void {
  sendApiSuccess(req, res, {
    google: isGoogleOAuthConfigured,
  });
}

/**
 * Returns the authenticated user's profile, `platformRole`, and active tenant memberships.
 */
export async function getMeHandler(req: Request, res: Response): Promise<void> {
  try {
    const detectedTz = extractRequestTimeZone(req);
    const [tenants, profile] = await Promise.all([
      listUserTenants({
        userId: req.auth!.user.id,
        email: req.auth!.user.email,
        name: req.auth!.user.name,
      }),
      ensureUserProfile(req.auth!.user.id, detectedTz),
    ]);
    const effectiveTz = normalizeTimeZone(profile.timezone || detectedTz, 'UTC');
    sendApiSuccess(req, res, serializeCurrentUser(req.auth!, tenants, effectiveTz));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load profile');
  }
}

function forwardSetCookies(sourceHeaders: Headers, res: Response): void {
  const maybeGetSetCookie = (
    sourceHeaders as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  if (typeof maybeGetSetCookie === 'function') {
    for (const cookie of maybeGetSetCookie.call(sourceHeaders)) {
      res.append('Set-Cookie', cookie);
    }
    return;
  }
  const single = sourceHeaders.get('set-cookie');
  if (single) {
    res.append('Set-Cookie', single);
  }
}

/**
 * Starts Google OAuth inside a mobile Chrome Custom Tab / Safari View Controller so
 * Better Auth's state cookie and callback share the same `api.aifeedhq.com` browser session.
 */
export async function googleMobileStartHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const rawRedirect =
      typeof req.query.redirect === 'string' && req.query.redirect.trim()
        ? req.query.redirect.trim()
        : 'aifeedhq://auth-callback';

    if (!isAllowedMobileRedirectUri(rawRedirect)) {
      throw new AppError(
        'Invalid mobile OAuth redirect URI.',
        400,
        'VALIDATION_ERROR',
      );
    }

    if (!isGoogleOAuthConfigured) {
      res.redirect(
        302,
        buildMobileOauthRedirectUrl(rawRedirect, {
          oauthError: 'google_not_configured',
        }),
      );
      return;
    }

    const callbackUrl = `${authBaseUrl}/api/v1/auth/google/mobile-callback?redirect=${encodeURIComponent(
      rawRedirect,
    )}`;

    const betterAuthRes = await auth.api.signInSocial({
      body: {
        provider: 'google',
        callbackURL: callbackUrl,
      },
      headers: fromNodeHeaders(req.headers),
      asResponse: true,
    });

    forwardSetCookies(betterAuthRes.headers, res);

    let targetUrl = betterAuthRes.headers.get('location') || '';
    if (!targetUrl) {
      const json = (await betterAuthRes.json().catch(() => null)) as {
        url?: string;
      } | null;
      targetUrl = json?.url || '';
    }

    if (!targetUrl) {
      res.redirect(
        302,
        buildMobileOauthRedirectUrl(rawRedirect, {
          oauthError: 'oauth_init_failed',
        }),
      );
      return;
    }

    res.redirect(302, targetUrl);
  } catch (err) {
    sendControllerError(res, err, 'Failed to start mobile Google OAuth');
  }
}

/**
 * Receives the post-OAuth session on `api.aifeedhq.com`, mints a single-use 60s code,
 * and deep-links back to `aifeedhq://`, `exp://`, or Expo Web origin.
 */
export async function googleMobileCallbackHandler(
  req: Request,
  res: Response,
): Promise<void> {
  const rawRedirect =
    typeof req.query.redirect === 'string' && req.query.redirect.trim()
      ? req.query.redirect.trim()
      : 'aifeedhq://auth-callback';
  const safeRedirect = isAllowedMobileRedirectUri(rawRedirect)
    ? rawRedirect
    : 'aifeedhq://auth-callback';

  try {
    const incomingHeaders = fromNodeHeaders(req.headers);
    const sessionRes = await auth.api.getSession({
      headers: incomingHeaders,
      asResponse: true,
    });

    const headerToken = sessionRes.headers.get('set-auth-token')?.trim() || '';
    const sessionJson = (await sessionRes.json().catch(() => null)) as {
      session?: { token?: string };
      user?: { id?: string };
    } | null;

    const sessionToken = headerToken || sessionJson?.session?.token?.trim() || '';
    if (!sessionToken || !sessionJson?.user?.id) {
      res.redirect(
        302,
        buildMobileOauthRedirectUrl(safeRedirect, {
          oauthError: 'session_unavailable',
        }),
      );
      return;
    }

    const tokenRes = await (
      auth.api as unknown as {
        getToken?: (args: { headers: Headers }) => Promise<{ token?: string }>;
      }
    )
      .getToken?.({ headers: incomingHeaders })
      .catch(() => null);

    const code = await storeMobileOauthCode({
      sessionToken,
      ...(tokenRes?.token ? { jwtToken: tokenRes.token } : {}),
    });

    res.redirect(302, buildMobileOauthRedirectUrl(safeRedirect, { code }));
  } catch {
    res.redirect(
      302,
      buildMobileOauthRedirectUrl(safeRedirect, {
        oauthError: 'callback_failed',
      }),
    );
  }
}

/**
 * Exchanges the single-use 60s code for Better Auth session & JWT bearer tokens.
 */
export async function googleMobileExchangeHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as { code?: unknown };
    const code = typeof body.code === 'string' ? body.code : '';
    const tokens = await consumeMobileOauthCode(code);
    if (!tokens) {
      throw new AppError(
        'Google sign-in code is invalid or expired. Please try again.',
        401,
        'UNAUTHORIZED',
      );
    }
    sendApiSuccess(req, res, tokens);
  } catch (err) {
    sendControllerError(res, err, 'Failed to exchange mobile OAuth code');
  }
}
