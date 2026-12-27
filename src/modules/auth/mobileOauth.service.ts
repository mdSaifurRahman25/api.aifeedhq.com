import crypto from 'node:crypto';
import { getAllowedOrigins } from '../../config/env.js';
import { cacheDel, cacheGetJson, cacheSetJson } from '../../config/redis.js';

const MOBILE_OAUTH_CODE_PREFIX = 'mobile_oauth_code:';
const MOBILE_OAUTH_CODE_TTL_SEC = 120;
const MOBILE_OAUTH_POLL_PREFIX = 'mobile_oauth_poll:';
const MOBILE_OAUTH_POLL_TTL_SEC = 300;

export interface MobileOauthExchangePayload {
  sessionToken: string;
  jwtToken?: string;
}

export interface MobileOauthPollState {
  status: 'pending' | 'started' | 'ready' | 'expired';
  flowNonce?: string;
  code?: string;
}

function getMobileOauthHmacSecret(): string {
  return (
    process.env.BETTER_AUTH_SECRET?.trim() ||
    process.env.JWT_SECRET?.trim() ||
    'dev-mobile-oauth-fallback-secret'
  );
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function createMobileOauthFlowToken(): { nonce: string; cookieValue: string } {
  const nonce = crypto.randomBytes(24).toString('hex');
  const sig = crypto
    .createHmac('sha256', getMobileOauthHmacSecret())
    .update(nonce, 'utf8')
    .digest('hex');
  return { nonce, cookieValue: `${nonce}.${sig}` };
}

export function verifyMobileOauthFlowCookie(
  cookieHeader: string | undefined,
  queryNonce: string | undefined,
): boolean {
  const cleanNonce = (queryNonce || '').trim();
  if (!cookieHeader || !/^[a-f0-9]{24,64}$/i.test(cleanNonce)) {
    return false;
  }

  let cookieVal = '';
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const name = part.slice(0, eqIdx).trim();
    if (name === 'aifeedhq_mob_oauth') {
      cookieVal = decodeURIComponent(part.slice(eqIdx + 1).trim());
      break;
    }
  }
  const dotIdx = cookieVal.indexOf('.');
  if (dotIdx === -1) return false;
  const cookieNonce = cookieVal.slice(0, dotIdx);
  const cookieSig = cookieVal.slice(dotIdx + 1);
  if (!timingSafeHexEqual(cookieNonce, cleanNonce)) return false;

  const expectedSig = crypto
    .createHmac('sha256', getMobileOauthHmacSecret())
    .update(cleanNonce, 'utf8')
    .digest('hex');
  return timingSafeHexEqual(cookieSig, expectedSig);
}

/**
 * Validates that a mobile/web OAuth return URL is strictly one of our app schemes
 * (`aifeedhq://auth-callback`, Expo Go `exp://`/`exps://`), localhost dev, or an allowed web origin.
 */
export function isAllowedMobileRedirectUri(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'aifeedhq:') {
      return parsed.hostname === 'auth-callback' || parsed.pathname.includes('auth-callback');
    }
    if (parsed.protocol === 'exp:' || parsed.protocol === 'exps:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return getAllowedOrigins().includes(parsed.origin);
  } catch {
    return false;
  }
}

export function buildMobileOauthRedirectUrl(
  baseUrl: string,
  params: Record<string, string>,
): string {
  const parsed = new URL(baseUrl);
  for (const [k, v] of Object.entries(params)) {
    parsed.searchParams.set(k, v);
  }
  return parsed.toString();
}

export async function storeMobileOauthCode(
  payload: MobileOauthExchangePayload,
): Promise<string> {
  const code = crypto.randomBytes(24).toString('hex');
  await cacheSetJson(
    `${MOBILE_OAUTH_CODE_PREFIX}${code}`,
    payload,
    MOBILE_OAUTH_CODE_TTL_SEC,
  );
  return code;
}

export async function consumeMobileOauthCode(
  code: string,
): Promise<MobileOauthExchangePayload | null> {
  const clean = code.trim();
  if (!clean) return null;
  const key = `${MOBILE_OAUTH_CODE_PREFIX}${clean}`;
  const payload = await cacheGetJson<MobileOauthExchangePayload>(key);
  if (!payload || !payload.sessionToken) {
    return null;
  }
  await cacheDel(key);
  return payload;
}

export async function initMobileOauthPollSession(): Promise<string> {
  const pollId = crypto.randomBytes(24).toString('hex');
  await cacheSetJson(
    `${MOBILE_OAUTH_POLL_PREFIX}${pollId}`,
    { status: 'pending' } satisfies MobileOauthPollState,
    MOBILE_OAUTH_POLL_TTL_SEC,
  );
  return pollId;
}

export async function bindMobileOauthPollStart(
  pollId: string,
  flowNonce: string,
): Promise<boolean> {
  const clean = pollId.trim();
  if (!/^[a-f0-9]{24,64}$/i.test(clean) || !flowNonce) {
    return false;
  }
  const key = `${MOBILE_OAUTH_POLL_PREFIX}${clean}`;
  const state = await cacheGetJson<MobileOauthPollState>(key);
  if (!state || state.status !== 'pending') {
    return false;
  }
  await cacheSetJson(
    key,
    { status: 'started', flowNonce } satisfies MobileOauthPollState,
    MOBILE_OAUTH_POLL_TTL_SEC,
  );
  return true;
}

export async function completeMobileOauthPollSession(
  pollId: string,
  code: string,
  expectedFlowNonce?: string,
): Promise<boolean> {
  const clean = pollId.trim();
  if (!/^[a-f0-9]{24,64}$/i.test(clean)) {
    return false;
  }
  const key = `${MOBILE_OAUTH_POLL_PREFIX}${clean}`;
  if (expectedFlowNonce !== undefined) {
    const state = await cacheGetJson<MobileOauthPollState>(key);
    if (
      !state ||
      state.status !== 'started' ||
      !state.flowNonce ||
      !timingSafeHexEqual(state.flowNonce, expectedFlowNonce.trim())
    ) {
      return false;
    }
  }
  await cacheSetJson(
    key,
    { status: 'ready', code } satisfies MobileOauthPollState,
    120,
  );
  return true;
}

export async function readMobileOauthPollSession(
  pollId: string,
): Promise<MobileOauthPollState> {
  const clean = pollId.trim();
  if (!/^[a-f0-9]{24,64}$/i.test(clean)) {
    return { status: 'expired' };
  }
  const key = `${MOBILE_OAUTH_POLL_PREFIX}${clean}`;
  const state = await cacheGetJson<MobileOauthPollState>(key);
  if (!state) {
    return { status: 'expired' };
  }
  if (state.status === 'ready' && state.code) {
    await cacheDel(key);
    return state;
  }
  return { status: 'pending' };
}
