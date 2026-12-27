import { fromNodeHeaders } from 'better-auth/node';
import { Request, Response } from 'express';
import {
  auth,
  authBaseUrl,
  isGoogleOAuthConfigured,
} from '../../core/auth.js';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { extractRequestTimeZone, normalizeTimeZone } from '../../core/timezone.js';
import { findPlatformUserById } from '../../core/userLookup.js';
import { ensureUserProfile } from '../profile/profile.service.js';
import { listUserTenants } from '../tenants/tenants.service.js';
import { serializeCurrentUser } from './auth.view.js';
import {
  bindMobileOauthPollStart,
  buildMobileOauthRedirectUrl,
  completeMobileOauthPollSession,
  consumeMobileOauthCode,
  createMobileOauthFlowToken,
  initMobileOauthPollSession,
  isAllowedMobileRedirectUri,
  readMobileOauthPollSession,
  storeMobileOauthCode,
  verifyMobileOauthFlowCookie,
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
    const [tenants, profile, freshUser] = await Promise.all([
      listUserTenants({
        userId: req.auth!.user.id,
        email: req.auth!.user.email,
        name: req.auth!.user.name,
        emailVerified: req.auth!.user.emailVerified,
      }),
      ensureUserProfile(req.auth!.user.id, detectedTz),
      findPlatformUserById(req.auth!.user.id),
    ]);
    const effectiveTz = normalizeTimeZone(profile.timezone || detectedTz, 'UTC');
    const effectiveAvatarUrl = profile.avatarUrl || freshUser?.image || '';
    sendApiSuccess(
      req,
      res,
      serializeCurrentUser(req.auth!, tenants, effectiveTz, effectiveAvatarUrl),
    );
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

    const rawPollId =
      typeof req.query.pollId === 'string' &&
      /^[a-f0-9]{24,64}$/i.test(req.query.pollId.trim())
        ? req.query.pollId.trim()
        : '';

    const { nonce: flowNonce, cookieValue } = createMobileOauthFlowToken();
    let boundPollId = '';
    if (rawPollId) {
      const bound = await bindMobileOauthPollStart(rawPollId, flowNonce);
      if (bound) {
        boundPollId = rawPollId;
      }
    }

    res.cookie('aifeedhq_mob_oauth', cookieValue, {
      httpOnly: true,
      sameSite: 'lax',
      secure: authBaseUrl.startsWith('https://'),
      maxAge: 300_000,
      path: '/',
    });

    const callbackUrl = `${authBaseUrl}/api/v1/auth/google/mobile-callback?redirect=${encodeURIComponent(
      rawRedirect,
    )}&flowNonce=${encodeURIComponent(flowNonce)}${boundPollId ? `&pollId=${encodeURIComponent(boundPollId)}` : ''}`;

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
    const queryFlowNonce =
      typeof req.query.flowNonce === 'string' ? req.query.flowNonce.trim() : '';
    const hasValidFlow = verifyMobileOauthFlowCookie(req.headers.cookie, queryFlowNonce);
    res.clearCookie('aifeedhq_mob_oauth', { path: '/' });
    if (!hasValidFlow) {
      res.redirect(
        302,
        buildMobileOauthRedirectUrl(safeRedirect, {
          oauthError: 'invalid_oauth_state',
        }),
      );
      return;
    }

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

    const pollId =
      typeof req.query.pollId === 'string' ? req.query.pollId.trim() : '';
    if (pollId) {
      await completeMobileOauthPollSession(pollId, code, queryFlowNonce);
    }

    const targetUrl = buildMobileOauthRedirectUrl(safeRedirect, { code });
    const ua = String(req.headers['user-agent'] || '');
    const isCustomScheme =
      targetUrl.startsWith('aifeedhq://') ||
      targetUrl.startsWith('exp://') ||
      targetUrl.startsWith('exps://');

    if (isCustomScheme && /Android/i.test(ua)) {
      const htmlEscapedUrl = targetUrl
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      res.setHeader('Cache-Control', 'no-store');
      res
        .status(200)
        .type('text/html; charset=utf-8')
        .send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Google Sign-In Successful</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1120;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;padding:24px;text-align:center}
    .card{max-width:360px;width:100%;background:#111827;border:1px solid #1d293d;border-radius:16px;padding:24px}
    h1{font-size:18px;margin:0 0 8px}
    p{font-size:13.5px;color:#cbd5e1;margin:0 0 18px;line-height:1.5}
    a.btn{display:inline-block;width:100%;box-sizing:border-box;background:#9810fa;color:#fff;text-decoration:none;font-weight:600;font-size:15px;padding:14px 18px;border-radius:10px}
    .sub{font-size:12px;color:#90a1b9;margin-top:14px;margin-bottom:0}
  </style>
</head>
<body>
  <div class="card">
    <h1>Google Sign-In Successful</h1>
    <p>Your account is authenticated and your dashboard is ready.</p>
    <a class="btn" href="${htmlEscapedUrl}">Open AIFeedHQ App</a>
    <p class="sub">If your phone stays on this screen, tap <strong>Open AIFeedHQ App</strong> above or tap <strong>&times;</strong> (top-left) to view your dashboard.</p>
  </div>
  <script>setTimeout(function(){try{window.location.href=${JSON.stringify(targetUrl)};}catch(e){}},120);</script>
</body>
</html>`);
      return;
    }

    res.redirect(302, targetUrl);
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

export async function googleMobileInitHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const pollId = await initMobileOauthPollSession();
    sendApiSuccess(req, res, { pollId });
  } catch (err) {
    sendControllerError(res, err, 'Failed to initialize mobile Google OAuth');
  }
}

export async function googleMobilePollHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const pollId = typeof req.query.pollId === 'string' ? req.query.pollId : '';
    const state = await readMobileOauthPollSession(pollId);
    sendApiSuccess(req, res, state);
  } catch (err) {
    sendControllerError(res, err, 'Failed to poll mobile Google OAuth status');
  }
}
