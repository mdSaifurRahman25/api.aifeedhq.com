import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { encryptSecret } from '../../core/crypto.js';
import { AppError } from '../../core/errors.js';
import {
  getPublicBaseUrl,
  isObjectStorageConfigured,
  resolveManagedMediaLocalPath,
  uploadMediaToObjectStorage,
} from '../../core/storage.js';
import { isValidIanaTimeZone } from '../../core/timezone.js';
import { assertWorkspaceQuotaAvailable } from '../billing/quota.service.js';
import { SocialChannel } from '../channels/channels.model.js';
import { syncLegacyFacebookChannelFromWorkspace } from '../channels/channels.service.js';
import {
  buildWorkspaceVoicePreviewOverride,
  clearWorkspaceVoiceSyncCooldown,
  cloneVoiceFromAudioBuffer,
  convertAudioBufferToPlayableMp3,
  synthesizeSpeech,
} from '../content/tts.service.js';
import { getAiBrain } from '../google/brain.service.js';
import { UserProfile } from '../profile/profile.model.js';
import {
  AiBrainSource,
  extractWorkspaceVoiceSampleBinary,
  IWorkspaceConfig,
  WorkspaceConfig,
  WorkspaceContentLanguage,
  WorkspaceReelVisualStyle,
  WorkspaceVoiceMode,
} from './workspaces.model.js';

export interface WorkspaceInputBody {
  workspaceId?: string;
  name?: string;
  timezone?: string;
  contentLanguage?: WorkspaceContentLanguage;
  reelVisualStyle?: WorkspaceReelVisualStyle;
  googleSheetId?: string;
  googleDocBrainId?: string;
  aiBrainSource?: AiBrainSource;
  aiBrainText?: string;
  fbPageId?: string;
  fbPageAccessToken?: string;
  webhookVerifyToken?: string;
  autoPostEnabled?: boolean;
  autoCommentReplyEnabled?: boolean;
  autoInboxReplyEnabled?: boolean;
  voiceMode?: WorkspaceVoiceMode;
  selectedPlatformVoiceId?: string;
  selectedPlatformVoiceName?: string;
}

interface WorkspaceUpdateFields {
  name?: string;
  timezone?: string;
  contentLanguage?: WorkspaceContentLanguage;
  reelVisualStyle?: WorkspaceReelVisualStyle;
  googleSheetId?: string;
  googleDocBrainId?: string;
  aiBrainSource?: AiBrainSource;
  aiBrainText?: string;
  fbPageId?: string;
  fbPageAccessToken?: string;
  webhookVerifyToken?: string;
  autoPostEnabled?: boolean;
  autoCommentReplyEnabled?: boolean;
  autoInboxReplyEnabled?: boolean;
  voiceMode?: WorkspaceVoiceMode;
  selectedPlatformVoiceId?: string;
  selectedPlatformVoiceName?: string;
}

const MAX_IN_APP_BRAIN_CHARS = 30_000;

/**
 * Extracts a Google Sheets/Docs ID whether the user pastes a full `docs.google.com/.../d/<ID>/edit` URL
 * or the raw document/spreadsheet ID directly.
 */
export function extractGoogleResourceId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const urlMatch = /\/d\/([a-zA-Z0-9_-]{10,})/.exec(trimmed);
  if (urlMatch?.[1]) {
    return urlMatch[1];
  }
  return trimmed;
}

function buildUpdateFields(body: WorkspaceInputBody): WorkspaceUpdateFields {
  const updateFields: WorkspaceUpdateFields = {};
  if (typeof body.name === 'string' && body.name.trim()) {
    updateFields.name = body.name.trim();
  }
  if (typeof body.timezone === 'string') {
    const cleanTz = body.timezone.trim();
    if (cleanTz && !isValidIanaTimeZone(cleanTz)) {
      throw new AppError(
        'Invalid workspace IANA timezone (e.g. Asia/Dhaka, America/New_York)',
        400,
        'VALIDATION_ERROR',
      );
    }
    updateFields.timezone = cleanTz;
  }
  if (body.contentLanguage === 'bn' || body.contentLanguage === 'en' || body.contentLanguage === 'both') {
    updateFields.contentLanguage = body.contentLanguage;
  }
  if (
    body.reelVisualStyle === '2d_animation' ||
    body.reelVisualStyle === '3d_presenter' ||
    body.reelVisualStyle === 'mixed'
  ) {
    updateFields.reelVisualStyle = body.reelVisualStyle;
  }
  if (typeof body.googleSheetId === 'string') {
    updateFields.googleSheetId = extractGoogleResourceId(body.googleSheetId);
  }
  if (typeof body.googleDocBrainId === 'string') {
    updateFields.googleDocBrainId = extractGoogleResourceId(body.googleDocBrainId);
  }
  if (body.aiBrainSource === 'in_app' || body.aiBrainSource === 'google_doc') {
    updateFields.aiBrainSource = body.aiBrainSource;
  }
  if (typeof body.aiBrainText === 'string') {
    updateFields.aiBrainText = body.aiBrainText.trim().slice(0, MAX_IN_APP_BRAIN_CHARS);
  }
  if (typeof body.fbPageId === 'string') {
    updateFields.fbPageId = body.fbPageId.trim();
  }
  if (typeof body.webhookVerifyToken === 'string') {
    updateFields.webhookVerifyToken = body.webhookVerifyToken.trim();
  }
  if (typeof body.autoPostEnabled === 'boolean') {
    updateFields.autoPostEnabled = body.autoPostEnabled;
  }
  if (typeof body.autoCommentReplyEnabled === 'boolean') {
    updateFields.autoCommentReplyEnabled = body.autoCommentReplyEnabled;
  }
  if (typeof body.autoInboxReplyEnabled === 'boolean') {
    updateFields.autoInboxReplyEnabled = body.autoInboxReplyEnabled;
  }
  if (typeof body.fbPageAccessToken === 'string' && body.fbPageAccessToken.trim() !== '') {
    updateFields.fbPageAccessToken = encryptSecret(body.fbPageAccessToken.trim());
  }
  if (
    body.voiceMode === 'platform_default' ||
    body.voiceMode === 'catalog_preset' ||
    body.voiceMode === 'cloned_brand'
  ) {
    updateFields.voiceMode = body.voiceMode;
  }
  if (typeof body.selectedPlatformVoiceId === 'string') {
    updateFields.selectedPlatformVoiceId = body.selectedPlatformVoiceId.trim().slice(0, 120);
  }
  if (typeof body.selectedPlatformVoiceName === 'string') {
    updateFields.selectedPlatformVoiceName = body.selectedPlatformVoiceName.trim().slice(0, 120);
  }
  return updateFields;
}

/**
 * Resolves a workspace strictly scoped to `tenantId`.
 */
export async function resolveTenantWorkspace(
  tenantId: string,
  workspaceId?: string,
): Promise<IWorkspaceConfig | null> {
  const trimmedId = workspaceId?.trim();
  if (trimmedId) {
    if (!mongoose.Types.ObjectId.isValid(trimmedId)) {
      return null;
    }
    return WorkspaceConfig.findOne({ _id: trimmedId, tenantId });
  }
  return WorkspaceConfig.findOne({ tenantId }).sort({ createdAt: 1 });
}

/**
 * Resolves effective Google Sheet and Doc Brain IDs for a tenant workspace with env defaults.
 */
export async function resolveWorkspaceGoogleIds(
  tenantId: string,
  workspaceId?: string,
): Promise<{ googleSheetId: string; googleDocBrainId: string }> {
  const config = await resolveTenantWorkspace(tenantId, workspaceId);
  return {
    googleSheetId:
      config?.googleSheetId?.trim() || process.env.DEFAULT_GOOGLE_SHEET_ID?.trim() || '',
    googleDocBrainId:
      config?.googleDocBrainId?.trim() ||
      process.env.DEFAULT_GOOGLE_DOC_BRAIN_ID?.trim() ||
      '',
  };
}

/**
 * Returns whether a workspace has In-App AI Brain text (or legacy Google Doc Brain ID) configured.
 */
export function hasConfiguredWorkspaceAiBrain(
  workspace: IWorkspaceConfig | null | undefined,
): boolean {
  if (!workspace) return false;
  return Boolean(
    workspace.aiBrainText?.trim() ||
      workspace.googleDocBrainId?.trim() ||
      process.env.DEFAULT_GOOGLE_DOC_BRAIN_ID?.trim(),
  );
}

/**
 * Resolves the active AI Brain instructions for a workspace — prioritizing the
 * built-in In-App AI Brain box, with backward-compatible fallback for legacy Google Docs.
 */
export async function resolveWorkspaceBrainContent(
  workspace: IWorkspaceConfig | null | undefined,
  options: { forceRefresh?: boolean; tenantId?: string } = {},
): Promise<{
  source: AiBrainSource;
  documentId: string;
  title: string;
  content: string;
  fetchedAt: string;
  expiresAt: string;
  cached: boolean;
}> {
  const inAppText = workspace?.aiBrainText?.trim() || '';
  const docId =
    workspace?.googleDocBrainId?.trim() ||
    process.env.DEFAULT_GOOGLE_DOC_BRAIN_ID?.trim() ||
    '';

  const useInApp =
    Boolean(inAppText) || workspace?.aiBrainSource === 'in_app' || !docId;

  const lang = workspace?.contentLanguage || 'both';
  const langRuleBlock =
    lang === 'bn'
      ? '\n\n[WORKSPACE CONTENT LANGUAGE POLICY: BENGALI ONLY]\nWrite all generated posts, captions, voiceover scripts, and topic suggestions strictly in natural Bengali (বাংলা).'
      : lang === 'en'
        ? '\n\n[WORKSPACE CONTENT LANGUAGE POLICY: ENGLISH ONLY]\nWrite all generated posts, captions, voiceover scripts, and topic suggestions strictly in natural English.'
        : '\n\n[WORKSPACE CONTENT LANGUAGE POLICY: BOTH BENGALI & ENGLISH]\nThis workspace publishes both standalone Bengali (বাংলা) content and standalone English content. Match the language of the given topic cleanly (do not awkwardly mix Bengali and English sentences inside the same post).';

  if (useInApp) {
    if (!inAppText) {
      throw new AppError(
        'AI Brain is empty. Open Settings → AI Brain and add your brand instructions first.',
        400,
        'VALIDATION_ERROR',
      );
    }
    const nowIso = new Date().toISOString();
    return {
      source: 'in_app',
      documentId: 'in-app',
      title: `${workspace?.name || 'Workspace'} (In-App AI Brain)`,
      content: `${inAppText}${langRuleBlock}`,
      fetchedAt: nowIso,
      expiresAt: nowIso,
      cached: false,
    };
  }

  const brain = await getAiBrain(docId, {
    forceRefresh: options.forceRefresh,
    tenantId: options.tenantId || workspace?.tenantId,
  });

  return {
    source: 'google_doc',
    ...brain,
    content: `${brain.content}${langRuleBlock}`,
  };
}

/**
 * Resolves the effective IANA timezone for a workspace:
 * workspace override -> owner `UserProfile.timezone` -> caller/request timezone -> `'UTC'`.
 */
export async function resolveWorkspaceEffectiveTimeZone(
  workspace: IWorkspaceConfig | null | undefined,
  fallbackTimeZone?: string,
): Promise<string> {
  if (workspace?.timezone && isValidIanaTimeZone(workspace.timezone)) {
    return workspace.timezone.trim();
  }
  if (workspace?.userId) {
    const profile = await UserProfile.findOne({ userId: workspace.userId })
      .select({ timezone: 1 })
      .lean();
    if (profile?.timezone && isValidIanaTimeZone(profile.timezone)) {
      return profile.timezone.trim();
    }
  }
  if (fallbackTimeZone && isValidIanaTimeZone(fallbackTimeZone)) {
    return fallbackTimeZone.trim();
  }
  return 'UTC';
}

function resolveVoiceSampleBaseUrl(originHint?: string): string {
  const configured = getPublicBaseUrl();
  if (
    originHint &&
    (configured.includes('localhost') || configured.includes('127.0.0.1')) &&
    !originHint.includes('localhost') &&
    !originHint.includes('127.0.0.1')
  ) {
    return originHint.replace(/\/+$/, '');
  }
  return configured;
}

function buildPersistentVoiceSamplePublicUrl(
  workspaceId: string,
  originHint?: string,
  version = Date.now(),
): string {
  const base = resolveVoiceSampleBaseUrl(originHint);
  return `${base}/api/v1/workspaces/${encodeURIComponent(workspaceId)}/voice/sample?v=${version}`;
}

function inferAudioContentTypeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.m4a') return 'audio/mp4';
  if (ext === '.ogg') return 'audio/ogg';
  if (ext === '.webm') return 'audio/webm';
  return 'audio/mpeg';
}

async function migrateLegacyLocalVoiceSampleIfPresent(
  workspace: IWorkspaceConfig,
  originHint?: string,
): Promise<void> {
  const currentUrl = workspace.voiceSampleUrl?.trim() || '';
  if (!currentUrl.includes('/uploads/voices/')) {
    return;
  }

  // If binary sample is already persisted in MongoDB (e.g. pre-redeploy backfill), just upgrade the URL
  if (workspace.voiceSampleContentType?.trim()) {
    const nextUrl = buildPersistentVoiceSamplePublicUrl(workspace._id.toString(), originHint);
    await WorkspaceConfig.updateOne(
      { _id: workspace._id },
      { $set: { voiceSampleUrl: nextUrl } },
    );
    workspace.voiceSampleUrl = nextUrl;
    return;
  }

  const localPath = resolveManagedMediaLocalPath(undefined, currentUrl);
  if (!localPath) return;

  try {
    const buf = await fs.readFile(localPath);
    if (buf.byteLength > 0 && buf.byteLength <= MAX_VOICE_BYTES) {
      const contentType = inferAudioContentTypeFromPath(localPath);
      const nextUrl = buildPersistentVoiceSamplePublicUrl(workspace._id.toString(), originHint);
      await WorkspaceConfig.updateOne(
        { _id: workspace._id },
        {
          $set: {
            voiceSampleData: buf,
            voiceSampleContentType: contentType,
            voiceSampleUrl: nextUrl,
          },
        },
      );
      workspace.voiceSampleUrl = nextUrl;
      workspace.voiceSampleContentType = contentType;
    }
  } catch {
    // Legacy local file already removed on ephemeral container disk
  }
}

export async function listTenantWorkspaces(
  tenantId: string,
  originHint?: string,
): Promise<IWorkspaceConfig[]> {
  const workspaces = await WorkspaceConfig.find({ tenantId }).sort({ createdAt: 1 });
  for (const ws of workspaces) {
    if (ws.voiceSampleUrl?.includes('/uploads/voices/')) {
      await migrateLegacyLocalVoiceSampleIfPresent(ws, originHint);
    }
  }
  return workspaces;
}

export async function createWorkspace(
  tenantId: string,
  userId: string,
  body: WorkspaceInputBody,
): Promise<IWorkspaceConfig> {
  await assertWorkspaceQuotaAvailable(tenantId);

  const fbPageId = body.fbPageId?.trim() || '';

  if (fbPageId) {
    const duplicate = await WorkspaceConfig.findOne({ tenantId, fbPageId });
    if (duplicate) {
      throw new AppError(
        `Facebook Page ID ${fbPageId} is already connected in "${duplicate.name}".`,
        409,
        'CONFLICT',
      );
    }
  }

  const fields = buildUpdateFields(body);
  const created = await WorkspaceConfig.create({
    tenantId,
    userId,
    name: (typeof fields.name === 'string' && fields.name) || 'Facebook Page',
    timezone: fields.timezone ?? '',
    contentLanguage: fields.contentLanguage ?? 'both',
    googleSheetId: fields.googleSheetId ?? '',
    googleDocBrainId: fields.googleDocBrainId ?? '',
    aiBrainSource:
      fields.aiBrainSource ??
      (fields.googleDocBrainId && !fields.aiBrainText ? 'google_doc' : 'in_app'),
    aiBrainText: fields.aiBrainText ?? '',
    fbPageId,
    fbPageAccessToken: fields.fbPageAccessToken ?? '',
    webhookVerifyToken: fields.webhookVerifyToken ?? '',
    autoPostEnabled: fields.autoPostEnabled ?? false,
    autoCommentReplyEnabled: fields.autoCommentReplyEnabled ?? false,
    autoInboxReplyEnabled: fields.autoInboxReplyEnabled ?? false,
    voiceMode: fields.voiceMode ?? 'platform_default',
    selectedPlatformVoiceId: fields.selectedPlatformVoiceId ?? '',
    selectedPlatformVoiceName: fields.selectedPlatformVoiceName ?? '',
  });
  await syncLegacyFacebookChannelFromWorkspace(created);
  return created;
}

export async function updateWorkspace(
  tenantId: string,
  id: string,
  body: WorkspaceInputBody,
): Promise<IWorkspaceConfig> {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError('Invalid workspace ID', 400, 'VALIDATION_ERROR');
  }

  const fbPageId = body.fbPageId?.trim();
  if (fbPageId) {
    const duplicate = await WorkspaceConfig.findOne({
      tenantId,
      fbPageId,
      _id: { $ne: id },
    });
    if (duplicate) {
      throw new AppError(
        `Facebook Page ID ${fbPageId} is already used by "${duplicate.name}".`,
        409,
        'CONFLICT',
      );
    }
  }

  const fields = buildUpdateFields(body);
  const updated = await WorkspaceConfig.findOneAndUpdate(
    { _id: id, tenantId },
    { $set: fields },
    { returnDocument: 'after' },
  );

  if (!updated) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  await syncLegacyFacebookChannelFromWorkspace(updated);
  return updated;
}

export async function deleteWorkspace(tenantId: string, id: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError('Invalid workspace ID', 400, 'VALIDATION_ERROR');
  }

  const deleted = await WorkspaceConfig.findOneAndDelete({ _id: id, tenantId });
  if (!deleted) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  await SocialChannel.deleteMany({ tenantId, workspaceId: id });
}

export async function upsertLegacyWorkspace(
  tenantId: string,
  userId: string,
  body: WorkspaceInputBody,
): Promise<IWorkspaceConfig | null> {
  const existing = await resolveTenantWorkspace(tenantId, body.workspaceId);
  const fields = buildUpdateFields(body);

  if (!existing) {
    const created = await WorkspaceConfig.create({
      tenantId,
      userId,
      name: (typeof fields.name === 'string' && fields.name) || 'Primary Page',
      googleSheetId: fields.googleSheetId ?? '',
      googleDocBrainId: fields.googleDocBrainId ?? '',
      aiBrainSource:
        fields.aiBrainSource ??
        (fields.googleDocBrainId && !fields.aiBrainText ? 'google_doc' : 'in_app'),
      aiBrainText: fields.aiBrainText ?? '',
      fbPageId: fields.fbPageId ?? '',
      fbPageAccessToken: fields.fbPageAccessToken ?? '',
      webhookVerifyToken: fields.webhookVerifyToken ?? '',
      autoPostEnabled: fields.autoPostEnabled ?? false,
      autoCommentReplyEnabled: fields.autoCommentReplyEnabled ?? false,
      autoInboxReplyEnabled: fields.autoInboxReplyEnabled ?? false,
    });
    await syncLegacyFacebookChannelFromWorkspace(created);
    return created;
  }

  const updated = await WorkspaceConfig.findOneAndUpdate(
    { _id: existing._id, tenantId },
    { $set: fields },
    { returnDocument: 'after' },
  );
  if (updated) {
    await syncLegacyFacebookChannelFromWorkspace(updated);
  }
  return updated;
}

export interface WorkspaceVoiceUploadBody {
  audioBase64?: string;
  fileName?: string;
  mimeType?: string;
  voiceName?: string;
}

const MAX_VOICE_BYTES = 10 * 1024 * 1024;
const ALLOWED_VOICE_EXT: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/ogg': '.ogg',
  'audio/webm': '.webm',
};

function resolveVoiceFileMetadata(fileName?: string, mimeType?: string): {
  ext: string;
  contentType: string;
  cleanFileName: string;
} {
  const normalizedMime = (mimeType || '').split(';')[0].trim().toLowerCase();
  const rawExt = path.extname(fileName || '').toLowerCase();

  let ext = ALLOWED_VOICE_EXT[normalizedMime] || '';
  if (!ext && ['.mp3', '.wav', '.m4a', '.ogg', '.webm'].includes(rawExt)) {
    ext = rawExt;
  }
  if (!ext) {
    throw new AppError(
      'Unsupported audio format. Upload MP3, WAV, M4A, OGG, or WEBM (max 10MB).',
      400,
      'VALIDATION_ERROR',
    );
  }

  const contentType =
    normalizedMime && normalizedMime.startsWith('audio/')
      ? normalizedMime
      : ext === '.wav'
        ? 'audio/wav'
        : ext === '.m4a'
          ? 'audio/mp4'
          : ext === '.ogg'
            ? 'audio/ogg'
            : ext === '.webm'
              ? 'audio/webm'
              : 'audio/mpeg';

  return {
    ext,
    contentType,
    cleanFileName: `brand-voice${ext}`,
  };
}

async function removeLocalVoiceSampleIfAny(sampleUrl?: string): Promise<void> {
  if (!sampleUrl) return;
  const marker = '/uploads/voices/';
  const idx = sampleUrl.indexOf(marker);
  if (idx === -1) return;
  const fileName = path.basename(sampleUrl.slice(idx + marker.length));
  if (!fileName) return;
  const localPath = path.resolve(process.cwd(), 'uploads', 'voices', fileName);
  await fs.rm(localPath, { force: true }).catch(() => {});
}

async function runWorkspaceVoiceCloneAndPersist(params: {
  tenantId: string;
  id: string;
  displayVoiceName: string;
  storedUrl: string;
  voiceSampleData?: Buffer;
  voiceSampleContentType?: string;
  audioBuffer: Buffer;
  cleanFileName: string;
  contentType: string;
}): Promise<IWorkspaceConfig> {
  try {
    const cloned = await cloneVoiceFromAudioBuffer({
      title: params.displayVoiceName,
      audioBuffer: params.audioBuffer,
      fileName: params.cleanFileName,
      mimeType: params.contentType,
    });

    const updateDoc: Record<string, unknown> = {
      $set: {
        voiceName: params.displayVoiceName,
        voiceStatus: 'ready',
        voiceError: '',
        voiceSampleUrl: params.storedUrl,
        voiceSampleContentType: params.voiceSampleData
          ? params.voiceSampleContentType || 'audio/mpeg'
          : '',
        voiceMode: 'cloned_brand',
        voiceFishAudioId: cloned.provider === 'fish-audio' ? cloned.voiceId : '',
        voiceElevenLabsId: cloned.provider === 'elevenlabs' ? cloned.voiceId : '',
        voiceZeoToolId: cloned.provider === 'zeotool' ? cloned.voiceId : '',
        ...(params.voiceSampleData ? { voiceSampleData: params.voiceSampleData } : {}),
      },
      ...(!params.voiceSampleData ? { $unset: { voiceSampleData: 1 } } : {}),
    };

    const updated = await WorkspaceConfig.findOneAndUpdate(
      { _id: params.id, tenantId: params.tenantId },
      updateDoc,
      { returnDocument: 'after' },
    );
    clearWorkspaceVoiceSyncCooldown(params.id);
    if (!updated) {
      throw new AppError('Workspace not found', 404, 'NOT_FOUND');
    }
    return updated;
  } catch (err) {
    const errMessage =
      err instanceof AppError
        ? err.message
        : 'Voice training failed. Please check the audio quality and try again.';

    await removeLocalVoiceSampleIfAny(params.storedUrl);
    await WorkspaceConfig.findOneAndUpdate(
      { _id: params.id, tenantId: params.tenantId },
      {
        $set: {
          voiceName: params.displayVoiceName,
          voiceStatus: 'failed',
          voiceError: errMessage,
          voiceSampleUrl: '',
          voiceSampleContentType: '',
          voiceMode: 'platform_default',
          voiceFishAudioId: '',
          voiceElevenLabsId: '',
          voiceZeoToolId: '',
        },
        $unset: {
          voiceSampleData: 1,
        },
      },
    );
    clearWorkspaceVoiceSyncCooldown(params.id);

    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError(errMessage, 502, 'UPSTREAM_PROVIDER_ERROR');
  }
}

export async function uploadWorkspaceBrandVoice(
  tenantId: string,
  id: string,
  body: WorkspaceVoiceUploadBody,
  options: { asyncMode?: boolean; originHint?: string } = {},
): Promise<IWorkspaceConfig> {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError('Invalid workspace ID', 400, 'VALIDATION_ERROR');
  }

  const workspace = await WorkspaceConfig.findOne({ _id: id, tenantId });
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  const rawPayload = (body.audioBase64 || '').trim();
  if (!rawPayload) {
    throw new AppError('Audio sample payload is required', 400, 'VALIDATION_ERROR');
  }

  const dataUrlMatch = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/is.exec(rawPayload);
  const detectedMime = dataUrlMatch ? dataUrlMatch[1] : body.mimeType;
  const base64Body = (dataUrlMatch ? dataUrlMatch[2] : rawPayload).replace(/\s+/g, '');

  const meta = resolveVoiceFileMetadata(body.fileName, detectedMime);

  const rawAudioBuffer = Buffer.from(base64Body, 'base64');
  if (rawAudioBuffer.byteLength < 1024) {
    throw new AppError('Audio sample is too short or empty.', 400, 'VALIDATION_ERROR');
  }
  if (rawAudioBuffer.byteLength > MAX_VOICE_BYTES) {
    throw new AppError('Audio sample must be 10MB or smaller.', 400, 'VALIDATION_ERROR');
  }

  // Convert browser recordings (.webm/.ogg/.m4a) to MP3 when FFmpeg succeeds so <audio> displays exact duration
  const convertedMp3 =
    meta.ext !== '.mp3'
      ? await convertAudioBufferToPlayableMp3({
          audioBuffer: rawAudioBuffer,
          fileName: meta.cleanFileName,
        })
      : null;

  const finalExt = convertedMp3 ? convertedMp3.ext : meta.ext;
  const finalContentType = convertedMp3 ? convertedMp3.contentType : meta.contentType;
  const finalAudioBuffer = convertedMp3 ? convertedMp3.buffer : rawAudioBuffer;

  let storedUrl = '';
  let persistedSampleData: Buffer | undefined;
  let persistedSampleContentType = '';

  if (isObjectStorageConfigured()) {
    const storageFileName = `${id}-${crypto.randomUUID().slice(0, 8)}${finalExt}`;
    const stored = await uploadMediaToObjectStorage({
      buffer: finalAudioBuffer,
      key: `voices/${storageFileName}`,
      contentType: finalContentType,
      cleanupLocal: true,
    });
    storedUrl = stored.url;
  } else {
    // Persist directly in MongoDB so brand voice samples survive ephemeral Docker/Coolify container redeploys
    persistedSampleData = finalAudioBuffer;
    persistedSampleContentType = finalContentType;
    storedUrl = buildPersistentVoiceSamplePublicUrl(id, options.originHint);
  }

  await removeLocalVoiceSampleIfAny(workspace.voiceSampleUrl);

  const displayVoiceName =
    (body.voiceName || '').trim().slice(0, 80) || `${workspace.name} Voice`;

  if (options.asyncMode) {
    const queuedUpdate: Record<string, unknown> = {
      $set: {
        voiceName: displayVoiceName,
        voiceStatus: 'training',
        voiceError: '',
        voiceSampleUrl: storedUrl,
        voiceSampleContentType: persistedSampleContentType,
        voiceMode: 'platform_default',
        voiceFishAudioId: '',
        voiceElevenLabsId: '',
        voiceZeoToolId: '',
        ...(persistedSampleData ? { voiceSampleData: persistedSampleData } : {}),
      },
      ...(!persistedSampleData ? { $unset: { voiceSampleData: 1 } } : {}),
    };
    const queued = await WorkspaceConfig.findOneAndUpdate(
      { _id: id, tenantId },
      queuedUpdate,
      { returnDocument: 'after' },
    );
    clearWorkspaceVoiceSyncCooldown(id);
    if (!queued) {
      throw new AppError('Workspace not found', 404, 'NOT_FOUND');
    }

    void runWorkspaceVoiceCloneAndPersist({
      tenantId,
      id,
      displayVoiceName,
      storedUrl,
      voiceSampleData: persistedSampleData,
      voiceSampleContentType: persistedSampleContentType,
      audioBuffer: rawAudioBuffer,
      cleanFileName: meta.cleanFileName,
      contentType: meta.contentType,
    }).catch((err) => {
      console.warn('[tts:async-clone] Background voice training failed:', err instanceof Error ? err.message : err);
    });

    return queued;
  }

  return runWorkspaceVoiceCloneAndPersist({
    tenantId,
    id,
    displayVoiceName,
    storedUrl,
    voiceSampleData: persistedSampleData,
    voiceSampleContentType: persistedSampleContentType,
    audioBuffer: rawAudioBuffer,
    cleanFileName: meta.cleanFileName,
    contentType: meta.contentType,
  });
}

export async function getWorkspaceVoiceSampleBinary(
  workspaceId: string,
): Promise<{ buffer: Buffer; contentType: string }> {
  const cleanId = workspaceId.trim();
  if (!mongoose.Types.ObjectId.isValid(cleanId)) {
    throw new AppError('Voice sample not found', 404, 'NOT_FOUND');
  }

  const workspace = await WorkspaceConfig.findById(cleanId)
    .select('+voiceSampleData voiceSampleContentType voiceSampleUrl')
    .lean<Pick<IWorkspaceConfig, 'voiceSampleData' | 'voiceSampleContentType' | 'voiceSampleUrl'>>();

  if (!workspace) {
    throw new AppError('Voice sample not found', 404, 'NOT_FOUND');
  }

  const bin = extractWorkspaceVoiceSampleBinary(workspace);
  if (bin) {
    return bin;
  }

  // Fallback for legacy local disk files still present on a running container
  const localPath = resolveManagedMediaLocalPath(undefined, workspace.voiceSampleUrl);
  if (localPath) {
    try {
      const buffer = await fs.readFile(localPath);
      if (buffer.byteLength > 0) {
        const contentType = inferAudioContentTypeFromPath(localPath);
        void WorkspaceConfig.updateOne(
          { _id: cleanId },
          {
            $set: {
              voiceSampleData: buffer,
              voiceSampleContentType: contentType,
            },
          },
        ).catch(() => {});
        return { buffer, contentType };
      }
    } catch {
      // File already wiped on container redeploy
    }
  }

  throw new AppError('Voice sample not found', 404, 'NOT_FOUND');
}

export async function clearWorkspaceBrandVoice(
  tenantId: string,
  id: string,
): Promise<IWorkspaceConfig> {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError('Invalid workspace ID', 400, 'VALIDATION_ERROR');
  }

  const existing = await WorkspaceConfig.findOne({ _id: id, tenantId });
  if (!existing) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  await removeLocalVoiceSampleIfAny(existing.voiceSampleUrl);

  const updated = await WorkspaceConfig.findOneAndUpdate(
    { _id: id, tenantId },
    {
      $set: {
        voiceName: '',
        voiceStatus: 'none',
        voiceError: '',
        voiceSampleUrl: '',
        voiceSampleContentType: '',
        voiceMode: 'platform_default',
        voiceFishAudioId: '',
        voiceElevenLabsId: '',
        voiceZeoToolId: '',
      },
      $unset: {
        voiceSampleData: 1,
      },
    },
    { returnDocument: 'after' },
  );
  clearWorkspaceVoiceSyncCooldown(id);
  if (!updated) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  return updated;
}

export interface WorkspaceVoicePreviewBody {
  text?: string;
  voiceMode?: WorkspaceVoiceMode;
  selectedPlatformVoiceId?: string;
}

const DEFAULT_CUSTOMER_PREVIEW_TEXT =
  'আসসালামু আলাইকুম, আপনার ব্র্যান্ডের ভিডিও ও রিলস কনটেন্টে এই ভয়েসটি ব্যবহৃত হবে।';

export async function previewWorkspaceVoice(
  tenantId: string,
  id: string,
  body: WorkspaceVoicePreviewBody,
): Promise<{ audioBase64: string; engineLabel: string }> {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError('Invalid workspace ID', 400, 'VALIDATION_ERROR');
  }

  const workspace = await WorkspaceConfig.findOne({ _id: id, tenantId });
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  const previewText = (
    typeof body.text === 'string' && body.text.trim()
      ? body.text.trim()
      : DEFAULT_CUSTOMER_PREVIEW_TEXT
  ).slice(0, 220);

  const requestedMode: WorkspaceVoiceMode | undefined =
    body.voiceMode === 'platform_default' ||
    body.voiceMode === 'catalog_preset' ||
    body.voiceMode === 'cloned_brand'
      ? body.voiceMode
      : undefined;

  const hasCustomVoice = Boolean(
    workspace.voiceZeoToolId?.trim() ||
      workspace.voiceFishAudioId?.trim() ||
      workspace.voiceElevenLabsId?.trim(),
  );
  if (requestedMode === 'cloned_brand' && !hasCustomVoice) {
    throw new AppError(
      'Upload or record a 15–60 second voice sample and complete training first.',
      400,
      'VALIDATION_ERROR',
    );
  }

  if (requestedMode === 'catalog_preset') {
    const presetId = (
      typeof body.selectedPlatformVoiceId === 'string'
        ? body.selectedPlatformVoiceId
        : workspace.selectedPlatformVoiceId || ''
    ).trim();
    if (!presetId) {
      throw new AppError('Please select a voice from the catalog first.', 400, 'VALIDATION_ERROR');
    }
  }

  const override = await buildWorkspaceVoicePreviewOverride({
    workspace,
    mode: requestedMode,
    catalogVoiceId:
      typeof body.selectedPlatformVoiceId === 'string'
        ? body.selectedPlatformVoiceId
        : undefined,
  });

  const tempPath = path.join(os.tmpdir(), `aifeedhq-ws-voice-preview-${crypto.randomUUID()}.mp3`);
  try {
    const res = await synthesizeSpeech(previewText, tempPath, override);
    const buf = await fs.readFile(res.filePath);
    return {
      audioBase64: `data:audio/mpeg;base64,${buf.toString('base64')}`,
      engineLabel: res.provider === 'edge-tts' ? 'AIFeedHQ Standard' : 'AIFeedHQ Neural',
    };
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}
