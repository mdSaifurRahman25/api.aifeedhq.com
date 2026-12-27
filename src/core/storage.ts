import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';

export interface ObjectStorageConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl: string;
}

export interface StoredMediaResult {
  provider: 'r2' | 'local';
  key: string;
  url: string;
  filePath: string;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function encodeS3Key(key: string): string {
  return key
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Reads S3 / Cloudflare R2 configuration from environment variables.
 * Returns `null` when object storage is not configured so local `/uploads` remains active.
 */
export function getObjectStorageConfig(): ObjectStorageConfig | null {
  const endpoint = (
    process.env.OBJECT_STORAGE_ENDPOINT ||
    process.env.S3_ENDPOINT ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');
  const bucket = (process.env.OBJECT_STORAGE_BUCKET || process.env.S3_BUCKET || '').trim();
  const accessKeyId = (
    process.env.OBJECT_STORAGE_ACCESS_KEY_ID ||
    process.env.S3_ACCESS_KEY_ID ||
    ''
  ).trim();
  const secretAccessKey = (
    process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY ||
    process.env.S3_SECRET_ACCESS_KEY ||
    ''
  ).trim();

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    return null;
  }

  const region = (
    process.env.OBJECT_STORAGE_REGION ||
    process.env.S3_REGION ||
    'auto'
  ).trim();
  const publicBaseUrl = (
    process.env.OBJECT_STORAGE_PUBLIC_BASE_URL ||
    process.env.S3_PUBLIC_URL ||
    `${endpoint}/${bucket}`
  )
    .trim()
    .replace(/\/+$/, '');

  return {
    endpoint,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    publicBaseUrl,
  };
}

export function isObjectStorageConfigured(): boolean {
  return Boolean(getObjectStorageConfig());
}

export function getPublicBaseUrl(): string {
  return (
    process.env.PUBLIC_BASE_URL?.trim() ||
    process.env.BACKEND_URL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim() ||
    `http://localhost:${Number(process.env.PORT) || 5000}`
  ).replace(/\/+$/, '');
}

export function buildLocalPublicUploadUrl(filePath: string): string {
  const uploadsRoot = path.resolve(process.cwd(), 'uploads');
  const relative = path.relative(uploadsRoot, filePath).split(path.sep).join('/');
  return `${getPublicBaseUrl()}/uploads/${relative}`;
}

const CLEANABLE_UPLOAD_SUBDIRS = new Set(['images', 'videos', 'reels', 'stories', 'audios', 'vault']);
const MANAGED_UPLOAD_SUBDIRS = new Set([
  'images',
  'videos',
  'reels',
  'stories',
  'audios',
  'vault',
  'temp',
]);

export function getUploadsRootDir(): string {
  return path.resolve(process.cwd(), 'uploads');
}

/**
 * Resolves a local file path inside `uploads/{images,videos,stories,audios,vault}` (or `temp`
 * when `options.allowTemp` is set) from either `mediaPath` or `mediaUrl` (`/uploads/...`).
 * Never resolves `uploads/voices` or paths outside `uploads/`.
 */
export function resolveManagedMediaLocalPath(
  mediaPath?: string,
  mediaUrl?: string,
  options?: { allowTemp?: boolean },
): string | null {
  const uploadsRoot = getUploadsRootDir();
  const allowedDirs = options?.allowTemp ? MANAGED_UPLOAD_SUBDIRS : CLEANABLE_UPLOAD_SUBDIRS;
  const candidates: string[] = [];

  if (mediaPath?.trim()) {
    candidates.push(path.resolve(mediaPath.trim()));
  }

  if (mediaUrl?.trim()) {
    const rawUrl = mediaUrl.trim();
    const marker = '/uploads/';
    const idx = rawUrl.indexOf(marker);
    if (idx !== -1) {
      const relPart = rawUrl.slice(idx + marker.length).split('?')[0].split('#')[0];
      const decodedSegments = relPart
        .split('/')
        .filter(Boolean)
        .map((seg) => {
          try {
            return decodeURIComponent(seg);
          } catch {
            return seg;
          }
        });
      if (decodedSegments.length >= 2) {
        candidates.push(path.resolve(uploadsRoot, ...decodedSegments));
      }
    }
  }

  for (const candidate of candidates) {
    const rel = path.relative(uploadsRoot, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      continue;
    }
    const [topSubdir] = rel.split(path.sep);
    if (topSubdir && allowedDirs.has(topSubdir)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Signs an S3-compatible / Cloudflare R2 request using AWS Signature Version 4.
 */
export function buildSigV4Headers(params: {
  method: 'PUT' | 'DELETE';
  config: ObjectStorageConfig;
  canonicalUri: string;
  payloadHash: string;
  contentType?: string;
  host: string;
  now?: Date;
}): Record<string, string> {
  const now = params.now || new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const service = 's3';
  const scope = `${dateStamp}/${params.config.region}/${service}/aws4_request`;

  const canonicalHeaders =
    `host:${params.host}\n` +
    `x-amz-content-sha256:${params.payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    params.method,
    params.canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.config.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.config.region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto
    .createHmac('sha256', kSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${params.config.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    Authorization: authorization,
    ...(params.contentType ? { 'Content-Type': params.contentType } : {}),
    'x-amz-content-sha256': params.payloadHash,
    'x-amz-date': amzDate,
  };
}

export function buildSigV4PutHeaders(params: {
  config: ObjectStorageConfig;
  canonicalUri: string;
  payloadHash: string;
  contentType: string;
  host: string;
  now?: Date;
}): Record<string, string> {
  return buildSigV4Headers({ ...params, method: 'PUT' });
}

/**
 * Uploads a rendered image/video to Cloudflare R2 / S3-compatible object storage when configured,
 * or returns the local `/uploads/...` URL seamlessly when object storage env keys are omitted.
 */
export async function uploadMediaToObjectStorage(params: {
  filePath?: string;
  buffer?: Buffer;
  key: string;
  contentType: string;
  cleanupLocal?: boolean;
}): Promise<StoredMediaResult> {
  const cleanKey = params.key.replace(/^\/+/, '');
  const config = getObjectStorageConfig();

  if (!config) {
    if (!params.filePath) {
      throw new AppError(
        'filePath is required when Cloudflare R2 / S3 object storage is not configured',
        400,
        'VALIDATION_ERROR',
      );
    }
    return {
      provider: 'local',
      key: cleanKey,
      url: buildLocalPublicUploadUrl(params.filePath),
      filePath: params.filePath,
    };
  }

  const bodyBuffer =
    params.buffer ||
    (params.filePath ? await fs.readFile(params.filePath) : Buffer.alloc(0));
  if (bodyBuffer.byteLength === 0) {
    throw new AppError('Cannot upload empty media asset to object storage', 400, 'VALIDATION_ERROR');
  }

  const encodedKey = encodeS3Key(cleanKey);
  const endpointUrl = new URL(config.endpoint);
  const basePath = endpointUrl.pathname.replace(/\/+$/, '');
  const canonicalUri = `${basePath}/${encodeURIComponent(config.bucket)}/${encodedKey}`;
  const putUrl = `${endpointUrl.origin}${canonicalUri}`;
  const payloadHash = sha256Hex(bodyBuffer);

  const headers = buildSigV4PutHeaders({
    config,
    canonicalUri,
    payloadHash,
    contentType: params.contentType,
    host: endpointUrl.host,
  });

  const res = await fetch(putUrl, {
    method: 'PUT',
    headers,
    body: new Uint8Array(bodyBuffer),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new AppError(
      `Object storage upload failed (${res.status}): ${errText.slice(0, 200)}`,
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  const shouldDeleteLocal =
    params.filePath &&
    (params.cleanupLocal || process.env.OBJECT_STORAGE_DELETE_LOCAL === 'true');
  if (shouldDeleteLocal && params.filePath) {
    await fs.rm(params.filePath, { force: true }).catch(() => {});
  }

  return {
    provider: 'r2',
    key: cleanKey,
    url: `${config.publicBaseUrl}/${encodedKey}`,
    filePath: shouldDeleteLocal ? '' : params.filePath || '',
  };
}

/**
 * Hard-deletes a rendered media asset from local `/uploads/{images,videos,stories}`
 * and/or Cloudflare R2 / S3 object storage without keeping any shadow copy.
 */
export async function deleteMediaFromObjectStorage(params: {
  filePath?: string;
  mediaUrl?: string;
}): Promise<{
  deletedLocal: boolean;
  deletedRemote: boolean;
  freedBytes: number;
}> {
  let deletedLocal = false;
  let deletedRemote = false;
  let freedBytes = 0;

  const localPath = resolveManagedMediaLocalPath(params.filePath, params.mediaUrl);
  if (localPath) {
    try {
      const stat = await fs.stat(localPath);
      if (stat.isFile()) {
        freedBytes += stat.size;
        await fs.rm(localPath, { force: true });
        deletedLocal = true;
      }
    } catch {
      // Already deleted or not present locally
    }
  }

  const config = getObjectStorageConfig();
  const cleanUrl = params.mediaUrl?.trim() || '';
  if (config && cleanUrl.startsWith(`${config.publicBaseUrl}/`)) {
    const rawKey = cleanUrl
      .slice(`${config.publicBaseUrl}/`.length)
      .split('?')[0]
      .split('#')[0];
    const cleanKey = decodeURIComponent(rawKey).replace(/^\/+/, '');
    const [topPrefix] = cleanKey.split('/');
    if (cleanKey && topPrefix && CLEANABLE_UPLOAD_SUBDIRS.has(topPrefix)) {
      const encodedKey = encodeS3Key(cleanKey);
      const endpointUrl = new URL(config.endpoint);
      const basePath = endpointUrl.pathname.replace(/\/+$/, '');
      const canonicalUri = `${basePath}/${encodeURIComponent(config.bucket)}/${encodedKey}`;
      const deleteUrl = `${endpointUrl.origin}${canonicalUri}`;
      const emptyPayloadHash = sha256Hex('');

      const headers = buildSigV4Headers({
        method: 'DELETE',
        config,
        canonicalUri,
        payloadHash: emptyPayloadHash,
        host: endpointUrl.host,
      });

      const res = await fetch(deleteUrl, { method: 'DELETE', headers }).catch(() => null);
      if (res && (res.ok || res.status === 404)) {
        deletedRemote = res.status !== 404;
      }
    }
  }

  return { deletedLocal, deletedRemote, freedBytes };
}
