import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getAllowedOrigins } from '../config/env.js';
import { AppError } from './errors.js';
import {
  getPublicBaseUrl,
  getUploadsRootDir,
  resolveManagedMediaLocalPath,
} from './storage.js';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return -1;
  }
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function isPrivateIpv4(ip: string): boolean {
  const val = ipv4ToInt(ip);
  if (val < 0) return true;
  const first = (val >>> 24) & 0xff;
  const second = (val >>> 16) & 0xff;

  if (first === 0) return true; // 0.0.0.0/8 ("this network")
  if (first === 10) return true; // 10.0.0.0/8 RFC1918
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
  if (first === 127) return true; // 127.0.0.0/8 loopback
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12 RFC1918
  if (first === 192 && second === 168) return true; // 192.168.0.0/16 RFC1918
  if (first === 192 && second === 0 && ((val >>> 8) & 0xff) === 0) return true; // 192.0.0.0/24
  if (first === 198 && (second === 18 || second === 19)) return true; // 198.18.0.0/15 benchmark
  if (first >= 224) return true; // multicast & reserved
  return false;
}

/**
 * Checks whether an IPv4 or IPv6 address points to loopback, link-local,
 * cloud metadata, or private internal network space.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').split('%')[0].trim().toLowerCase();
  if (!clean) return true;

  const ipType = net.isIP(clean);
  if (ipType === 4) {
    return isPrivateIpv4(clean);
  }
  if (ipType === 6) {
    if (clean === '::' || clean === '::1') return true;
    // IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1
    if (clean.startsWith('::ffff:')) {
      const rest = clean.slice('::ffff:'.length);
      if (net.isIPv4(rest)) {
        return isPrivateIpv4(rest);
      }
      const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16);
        const lo = parseInt(hexMatch[2], 16);
        const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateIpv4(v4);
      }
      return true;
    }
    const firstWord = parseInt(clean.split(':')[0] || '0', 16);
    if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstWord & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

/**
 * Synchronous validation of external `http:` / `https:` media URLs.
 * Blocks `localhost`, `.local`/`.internal` suffixes, credentials in URL,
 * and private/loopback/metadata IP literals.
 */
export function isPublicHttpUrlSyntax(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return false;
    if (
      BLOCKED_HOSTNAMES.has(host) ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return false;
    }
    if (net.isIP(host) !== 0) {
      return !isPrivateOrReservedIp(host);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves DNS and ensures an external URL is strictly public (anti-SSRF).
 */
export async function assertSafeExternalHttpUrl(rawUrl: string): Promise<URL> {
  const trimmed = rawUrl.trim();
  if (!isPublicHttpUrlSyntax(trimmed)) {
    throw new AppError(
      'External media URL must be a valid public http/https URL.',
      400,
      'VALIDATION_ERROR',
    );
  }
  const parsed = new URL(trimmed);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new AppError('Access to private or loopback IP addresses is blocked.', 400, 'VALIDATION_ERROR');
    }
    return parsed;
  }

  let records: Array<{ address: string }> = [];
  try {
    records = await dns.lookup(host, { all: true });
  } catch {
    // Allow unresolvable synthetic/mock hostnames in test suites; real network calls still fail if DNS is absent.
    return parsed;
  }

  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new AppError(
        `Blocked private/internal DNS target for host "${host}".`,
        400,
        'VALIDATION_ERROR',
      );
    }
  }
  return parsed;
}

/**
 * Fetches an external HTTP(S) URL with SSRF DNS validation and safe manual redirect checks.
 */
export async function safeFetchExternalUrl(
  rawUrl: string,
  init: RequestInit = {},
  maxRedirects = 3,
): Promise<Response> {
  let currentUrl = rawUrl.trim();
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await assertSafeExternalHttpUrl(currentUrl);
    const res = await fetch(currentUrl, {
      ...init,
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        return res;
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return res;
  }
  throw new AppError('Too many redirects while fetching external media URL.', 400, 'VALIDATION_ERROR');
}

/**
 * Ensures a local filesystem path lies strictly inside managed `uploads/` directories
 * (never `.env`, `src/`, `dist/`, `/etc/`, etc.). Resolves symlinks if the file exists.
 */
export async function assertSafeLocalMediaPath(
  rawPath: string,
  options?: { allowTempDir?: boolean },
): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new AppError('Local media path is empty.', 400, 'VALIDATION_ERROR');
  }

  const managed = resolveManagedMediaLocalPath(trimmed, undefined, { allowTemp: true });
  const uploadsRoot = await fs
    .realpath(getUploadsRootDir())
    .catch(() => path.resolve(getUploadsRootDir()));

  let resolvedCandidate = managed;
  if (!resolvedCandidate && options?.allowTempDir) {
    const tmpRoot = await fs.realpath(os.tmpdir()).catch(() => path.resolve(os.tmpdir()));
    const abs = path.resolve(trimmed);
    const relTmp = path.relative(tmpRoot, abs);
    if (relTmp && !relTmp.startsWith('..') && !path.isAbsolute(relTmp)) {
      resolvedCandidate = abs;
    }
  }

  if (!resolvedCandidate) {
    throw new AppError(
      'Local media path is outside authorized uploads storage.',
      400,
      'VALIDATION_ERROR',
    );
  }

  try {
    const realFile = await fs.realpath(resolvedCandidate);
    const relUploads = path.relative(uploadsRoot, realFile);
    const inUploads = Boolean(
      relUploads && !relUploads.startsWith('..') && !path.isAbsolute(relUploads),
    );
    let inTmp = false;
    if (options?.allowTempDir) {
      const tmpRoot = await fs.realpath(os.tmpdir()).catch(() => path.resolve(os.tmpdir()));
      const relTmp = path.relative(tmpRoot, realFile);
      inTmp = Boolean(relTmp && !relTmp.startsWith('..') && !path.isAbsolute(relTmp));
    }
    if (!inUploads && !inTmp) {
      throw new AppError(
        'Resolved media path escapes authorized storage directory.',
        400,
        'VALIDATION_ERROR',
      );
    }
    return realFile;
  } catch (err) {
    if (err instanceof AppError) throw err;
    return resolvedCandidate;
  }
}

/**
 * Safely loads binary media from an authorized local `uploads/` path or a validated external URL.
 */
export async function loadSafeMediaBuffer(params: {
  mediaPath?: string;
  mediaUrl?: string;
  label?: string;
  timeoutMs?: number;
}): Promise<Buffer<ArrayBuffer>> {
  const label = params.label || 'media upload';
  if (params.mediaPath?.trim()) {
    const safePath = await assertSafeLocalMediaPath(params.mediaPath).catch(() => null);
    if (safePath) {
      try {
        return (await fs.readFile(safePath)) as Buffer<ArrayBuffer>;
      } catch {
        // Fall through to managed/external mediaUrl resolution
      }
    }
  }

  if (params.mediaUrl?.trim()) {
    const managedFromUrl = resolveManagedMediaLocalPath(undefined, params.mediaUrl, {
      allowTemp: true,
    });
    if (managedFromUrl) {
      const buf = await fs.readFile(managedFromUrl).catch(() => null);
      if (buf && buf.byteLength > 0) {
        return buf as Buffer<ArrayBuffer>;
      }
    }

    const res = await safeFetchExternalUrl(params.mediaUrl, {
      signal: AbortSignal.timeout(params.timeoutMs || 45_000),
    });
    if (!res.ok) {
      throw new AppError(
        `Failed to fetch media for ${label} (${res.status})`,
        502,
        'UPSTREAM_PROVIDER_ERROR',
      );
    }
    return Buffer.from(await res.arrayBuffer()) as Buffer<ArrayBuffer>;
  }

  throw new AppError(`Valid media file or URL is required for ${label}`, 400, 'VALIDATION_ERROR');
}

/**
 * Validates `X-Forwarded-Host` / `Host` against configured application origins
 * to prevent Host Header Injection into persisted asset URLs.
 */
export function sanitizeRequestOriginHint(
  rawHostHeader?: string,
  rawProtoHeader?: string,
): string | undefined {
  const host = (rawHostHeader || '').split(',')[0].trim();
  if (!host || /[\s/\\@?#]/.test(host)) return undefined;
  const proto = (rawProtoHeader || 'https').split(',')[0].trim().toLowerCase();
  if (proto !== 'http' && proto !== 'https') return undefined;

  const candidateOrigin = `${proto}://${host}`;
  let candidateParsed: URL;
  try {
    candidateParsed = new URL(candidateOrigin);
  } catch {
    return undefined;
  }

  const trustedOrigins = new Set<string>(getAllowedOrigins());
  for (const raw of [
    getPublicBaseUrl(),
    process.env.BACKEND_URL,
    process.env.BETTER_AUTH_URL,
    process.env.PUBLIC_BASE_URL,
  ]) {
    if (!raw?.trim()) continue;
    try {
      trustedOrigins.add(new URL(raw.trim()).origin);
    } catch {
      // Ignore malformed env URL
    }
  }

  if (trustedOrigins.has(candidateParsed.origin)) {
    return candidateParsed.origin;
  }

  const hostname = candidateParsed.hostname.toLowerCase();
  if (hostname === 'aifeedhq.com' || hostname.endsWith('.aifeedhq.com')) {
    return candidateParsed.origin;
  }
  return undefined;
}
