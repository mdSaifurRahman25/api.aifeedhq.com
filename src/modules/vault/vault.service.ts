import mongoose from 'mongoose';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AppError } from '../../core/errors.js';
import {
  deleteMediaFromObjectStorage,
  uploadMediaToObjectStorage,
} from '../../core/storage.js';
import { ensureTenantBillingState } from '../billing/quota.service.js';
import { resolveFfmpegBinary } from '../content/ffmpeg.service.js';
import { BrandAsset, BrandAssetType, IBrandAsset } from './vault.model.js';

const execFileAsync = promisify(execFile);
const UPLOADS_VAULT_DIR = path.resolve(process.cwd(), 'uploads', 'vault');
const MAX_UPLOAD_RAW_BYTES = 18 * 1024 * 1024;

function parseDataUrlPayload(dataUrl: string): {
  kind: 'image' | 'video';
  ext: string;
  mimeType: string;
  buffer: Buffer;
} {
  const imgMatch = dataUrl
    .trim()
    .match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (imgMatch) {
    const sub = imgMatch[1].toLowerCase() === 'jpg' ? 'jpeg' : imgMatch[1].toLowerCase();
    const buffer = Buffer.from(imgMatch[2].replace(/\s+/g, ''), 'base64');
    return { kind: 'image', ext: sub === 'jpeg' ? 'jpg' : sub, mimeType: `image/${sub}`, buffer };
  }

  const vidMatch = dataUrl
    .trim()
    .match(/^data:video\/(mp4|quicktime|webm);base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (vidMatch) {
    const sub = vidMatch[1].toLowerCase();
    const ext = sub === 'quicktime' ? 'mov' : sub;
    const buffer = Buffer.from(vidMatch[2].replace(/\s+/g, ''), 'base64');
    return { kind: 'video', ext, mimeType: `video/${sub}`, buffer };
  }

  throw new AppError(
    'Unsupported asset format. Upload PNG, JPG, WebP images or MP4/MOV/WebM B-Roll clips.',
    400,
    'VALIDATION_ERROR',
  );
}

async function compressVaultAssetWithFfmpeg(params: {
  inputPath: string;
  outputPath: string;
  type: BrandAssetType;
}): Promise<boolean> {
  let ffmpeg = '';
  try {
    ffmpeg = resolveFfmpegBinary();
  } catch {
    ffmpeg = '';
  }
  if (!ffmpeg) return false;

  if (params.type === 'broll_video') {
    await execFileAsync(
      ffmpeg,
      [
        '-y',
        '-i',
        params.inputPath,
        '-t',
        '10',
        '-vf',
        'scale=1280:720:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-an',
        '-movflags',
        '+faststart',
        params.outputPath,
      ],
      { timeout: 60_000 },
    );
    return true;
  }

  const maxDim = params.type === 'logo' ? 512 : 1280;
  await execFileAsync(
    ffmpeg,
    [
      '-y',
      '-i',
      params.inputPath,
      '-vf',
      `scale=${maxDim}:${maxDim}:force_original_aspect_ratio=decrease`,
      '-frames:v',
      '1',
      params.outputPath,
    ],
    { timeout: 30_000 },
  );
  return true;
}

export async function getVaultOverview(tenantId: string, workspaceId?: string) {
  const { plan } = await ensureTenantBillingState(tenantId);
  const limitBytes = Math.max(0, (plan.vaultLimitMb || 0) * 1024 * 1024);

  const filter: Record<string, unknown> = { tenantId };
  if (workspaceId?.trim()) {
    filter.$or = [{ workspaceId: workspaceId.trim() }, { workspaceId: '' }];
  }

  const allTenantAssets = await BrandAsset.find({ tenantId }).sort({ createdAt: -1 }).lean();
  const usedBytes = allTenantAssets.reduce((sum, a) => sum + (a.sizeBytes || 0), 0);

  const filtered = workspaceId?.trim()
    ? allTenantAssets.filter((a) => !a.workspaceId || a.workspaceId === workspaceId.trim())
    : allTenantAssets;

  return {
    limitMb: plan.vaultLimitMb || 0,
    limitBytes,
    usedBytes,
    remainingBytes: Math.max(0, limitBytes - usedBytes),
    assets: filtered.map((a) => ({
      id: a._id.toString(),
      workspaceId: a.workspaceId,
      type: a.type,
      name: a.name,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      durationSec: a.durationSec,
      mediaUrl: a.mediaUrl,
      createdAt: a.createdAt,
    })),
  };
}

export async function uploadVaultAsset(params: {
  tenantId: string;
  workspaceId?: string;
  type: BrandAssetType;
  name: string;
  dataUrl: string;
}): Promise<IBrandAsset> {
  const { plan } = await ensureTenantBillingState(params.tenantId);
  const limitBytes = Math.max(0, (plan.vaultLimitMb || 0) * 1024 * 1024);
  if (limitBytes <= 0) {
    throw new AppError(
      `Your ${plan.name} plan includes 0 MB of Brand Asset Vault storage. Upgrade to Starter (15 MB) or higher to save reusable logos & B-Roll.`,
      402,
      'QUOTA_EXCEEDED',
      { limitMb: 0, resource: 'vault' },
    );
  }

  const parsed = parseDataUrlPayload(params.dataUrl);
  if (parsed.buffer.byteLength === 0 || parsed.buffer.byteLength > MAX_UPLOAD_RAW_BYTES) {
    throw new AppError('Asset payload must be between 1 byte and 18 MB.', 400, 'VALIDATION_ERROR');
  }
  if (params.type === 'broll_video' && parsed.kind !== 'video') {
    throw new AppError('broll_video requires an MP4, MOV, or WebM video.', 400, 'VALIDATION_ERROR');
  }
  if ((params.type === 'logo' || params.type === 'image') && parsed.kind !== 'image') {
    throw new AppError('logo and image assets require PNG, JPG, or WebP.', 400, 'VALIDATION_ERROR');
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-vault-'));
  const rawInputPath = path.join(tempDir, `in.${parsed.ext}`);
  const outExt =
    params.type === 'broll_video' ? 'mp4' : params.type === 'logo' ? 'png' : 'webp';
  const outMime =
    params.type === 'broll_video'
      ? 'video/mp4'
      : params.type === 'logo'
        ? 'image/png'
        : 'image/webp';
  const compressedPath = path.join(tempDir, `out.${outExt}`);

  try {
    await fs.writeFile(rawInputPath, parsed.buffer);
    const compressed = await compressVaultAssetWithFfmpeg({
      inputPath: rawInputPath,
      outputPath: compressedPath,
      type: params.type,
    }).catch(() => false);

    const finalBuffer = compressed
      ? await fs.readFile(compressedPath)
      : parsed.buffer;
    const finalExt = compressed ? outExt : parsed.ext;
    const finalMime = compressed ? outMime : parsed.mimeType;

    const existing = await BrandAsset.find({ tenantId: params.tenantId }).select({ sizeBytes: 1 }).lean();
    const usedBytes = existing.reduce((sum, a) => sum + (a.sizeBytes || 0), 0);

    if (usedBytes + finalBuffer.byteLength > limitBytes) {
      const usedMb = (usedBytes / (1024 * 1024)).toFixed(2);
      const maxMb = plan.vaultLimitMb;
      throw new AppError(
        `Brand Asset Vault full (${usedMb} MB / ${maxMb} MB used). Delete an old asset or upgrade your plan.`,
        402,
        'QUOTA_EXCEEDED',
        { usedBytes, limitBytes, requiredBytes: finalBuffer.byteLength, resource: 'vault' },
      );
    }

    const filename = `vault-${params.tenantId.slice(-6)}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.${finalExt}`;
    const localTarget = path.join(UPLOADS_VAULT_DIR, filename);
    await fs.mkdir(UPLOADS_VAULT_DIR, { recursive: true });
    await fs.writeFile(localTarget, finalBuffer);

    const stored = await uploadMediaToObjectStorage({
      filePath: localTarget,
      buffer: finalBuffer,
      key: `vault/${filename}`,
      contentType: finalMime,
    });

    return BrandAsset.create({
      tenantId: params.tenantId,
      workspaceId: params.workspaceId?.trim() || '',
      type: params.type,
      name: params.name.trim().slice(0, 120) || `Asset ${new Date().toLocaleDateString()}`,
      mimeType: finalMime,
      sizeBytes: finalBuffer.byteLength,
      durationSec: params.type === 'broll_video' ? 10 : 0,
      mediaUrl: stored.url,
      mediaPath: stored.filePath,
      storageKey: stored.key,
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function deleteVaultAsset(tenantId: string, assetId: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(assetId)) {
    throw new AppError('Invalid asset ID', 400, 'VALIDATION_ERROR');
  }
  const asset = await BrandAsset.findOne({ _id: assetId, tenantId });
  if (!asset) {
    throw new AppError('Brand asset not found', 404, 'NOT_FOUND');
  }

  await deleteMediaFromObjectStorage({
    filePath: asset.mediaPath,
    mediaUrl: asset.mediaUrl,
  }).catch(() => undefined);

  await BrandAsset.deleteOne({ _id: asset._id });
}
