import crypto from 'node:crypto';
import { getAllowedOrigins } from '../../config/env.js';
import { cacheDel, cacheGetJson, cacheSetJson } from '../../config/redis.js';

const MOBILE_OAUTH_CODE_PREFIX = 'mobile_oauth_code:';
const MOBILE_OAUTH_CODE_TTL_SEC = 60;

export interface MobileOauthExchangePayload {
  sessionToken: string;
  jwtToken?: string;
}

/**
 * Validates that a mobile/web OAuth return URL is strictly one of our app schemes
 * (`aifeedhq://`, Expo Go `exp://`/`exps://`), localhost dev, or an allowed web origin.
 */
export function isAllowedMobileRedirectUri(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'aifeedhq:') return true;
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
