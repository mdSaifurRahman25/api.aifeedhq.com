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

export function buildLocalPublicUploadUrl(filePath: string): string {
  const uploadsRoot = path.resolve(process.cwd(), 'uploads');
  const relative = path.relative(uploadsRoot, filePath).split(path.sep).join('/');
  const baseUrl = (
    process.env.PUBLIC_BASE_URL ||
    process.env.BACKEND_URL ||
    `http://localhost:${Number(process.env.PORT) || 5000}`
  ).replace(/\/+$/, '');
  return `${baseUrl}/uploads/${relative}`;
}

/**
 * Signs an S3-compatible / Cloudflare R2 `PUT` request using AWS Signature Version 4.
 */
export function buildSigV4PutHeaders(params: {
  config: ObjectStorageConfig;
  canonicalUri: string;
  payloadHash: string;
  contentType: string;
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
    'PUT',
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
    'Content-Type': params.contentType,
    'x-amz-content-sha256': params.payloadHash,
    'x-amz-date': amzDate,
  };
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
