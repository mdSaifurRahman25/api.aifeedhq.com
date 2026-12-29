import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { consumeRateLimit } from '../../config/redis.js';
import { AppError } from '../../core/errors.js';
import {
  isObjectStorageConfigured,
  resolveManagedMediaLocalPath,
  uploadMediaToObjectStorage,
} from '../../core/storage.js';
import {
  assertSafeLocalMediaPath,
  isPublicHttpUrlSyntax,
  safeFetchExternalUrl,
} from '../../core/urlSecurity.js';
import { recordAiCostTelemetry } from '../admin/costTelemetry.service.js';
import { getEffectiveAiPlatformSettings } from '../admin/platformSettings.service.js';
import { Subscription } from '../billing/billing.model.js';
import {
  debitTenantCredits,
  getTenantCreditWallet,
  refundTenantCredits,
} from '../billing/credit.service.js';
import { renderMotionGraphicsReelAsset } from '../content/content.service.js';
import {
  direct3dSceneBeat,
  normalizeCharacter3dId,
  type Character3dEmotion,
  type Character3dFraming,
  type Character3dGesture,
  type Character3dId,
  type Character3dSide,
} from '../content/character3d.service.js';
import {
  cleanRecordedVoiceAudio,
  concatAudioClips,
  generateNeutralStudioBackdropPng,
  getAudioDurationSec,
  HybridSceneClipSpec,
  LongVideoResolution,
  LongVideoSubtitleStyle,
  probeVideoClipDurationSec,
  ReelEnterDirection,
  ReelMotionBackdropTheme,
  ReelMusicPreset,
  ReelSubtitlePosition,
  ReelVisualMotion,
  renderHybridTimelineVideo,
  trimSpeechClipAudio,
} from '../content/ffmpeg.service.js';
import {
  HyperFramesMotionSceneInput,
  HyperFramesTemplateId,
  renderHyperFramesMotionVideo,
} from '../content/hyperframes.service.js';
import {
  matchFinanceSceneForText,
  matchFinanceSceneStrict,
  resolveFinanceSceneAssetPath,
} from '../content/financeLibrary.js';
import { generateImage } from '../content/imageGenerator.service.js';
import {
  enhanceVisualPromptWithArtDirection,
  generateMotionGraphicsScript,
  generatePostPlan,
  generateVideoSceneVisualPrompts,
  hasUsableEnglishVisualPrompt,
} from '../content/textGenerator.service.js';
import {
  getAvailableTtsProvider,
  resolveWorkspaceVoiceOverride,
  synthesizeSpeech,
  TtsOverrideConfig,
} from '../content/tts.service.js';
import { assertContentPolicyAllowed } from '../moderation/contentPolicy.service.js';
import { IPostLog, PostType } from '../posts/posts.model.js';
import {
  scheduleBulkInAppPosts,
} from '../posts/posts.service.js';
import { IWorkspaceConfig } from '../workspaces/workspaces.model.js';
import {
  resolveTenantWorkspace,
  resolveWorkspaceBrainContent,
} from '../workspaces/workspaces.service.js';
import { transcribeAudioWithGemini } from './geminiStt.service.js';

export type VideoVisualMode =
  | 'hyperframes_motion'
  | '2d_animation'
  | 'ai_images'
  | 'hybrid'
  | '3d_presenter';
export type VideoVoiceSource = 'ai' | 'recorded';

export interface StudioVideoSceneInput {
  headline?: string;
  visualPrompt?: string;
  narration?: string;
  durationSec?: number;
  mediaKind?: '2d' | 'ai_image' | 'custom_image' | 'custom_clip';
  presetCharacterId?: string;
  sceneVisualId?: string;
  characterId?: Character3dId;
  emotion?: Character3dEmotion;
  gesture?: Character3dGesture;
  framing?: Character3dFraming;
  side?: Character3dSide;
  customImageUrl?: string;
  customImagePath?: string;
  customClipUrl?: string;
  customClipPath?: string;
  visualMotion?: ReelVisualMotion;
  enterDirection?: ReelEnterDirection;
  sfxKind?: 'whoosh' | 'pop' | 'cash' | 'alert' | 'none';
}

export interface QueuedStudioVideoPayload {
  visualMode: VideoVisualMode;
  character3dId?: Character3dId;
  voiceSource: VideoVoiceSource;
  customAudioPath?: string;
  customAudioUrl?: string;
  voiceoverScript?: string;
  scenes: StudioVideoSceneInput[];
  resolution?: LongVideoResolution;
  subtitleStyle?: LongVideoSubtitleStyle;
  subtitlePosition?: ReelSubtitlePosition;
  backdropTheme?: ReelMotionBackdropTheme;
  templateId?: HyperFramesTemplateId;
  musicPreset?: ReelMusicPreset;
  logoUrl?: string;
  logoPath?: string;
  creditDebitKey?: string;
  creditsCharged?: number;
}

const UPLOADS_TEMP_DIR = path.resolve(process.cwd(), 'uploads', 'temp');
const UPLOADS_AUDIOS_DIR = path.resolve(process.cwd(), 'uploads', 'audios');

function decodeAudioDataUrl(dataUrl: string): { ext: string; mimeType: string; buffer: Buffer } {
  const match = dataUrl
    .trim()
    .match(/^data:(audio\/[a-z0-9.+-]+|video\/webm)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) {
    throw new AppError(
      'Invalid audio recording payload. Expected base64 MP3, WebM, WAV, or M4A audio.',
      400,
      'VALIDATION_ERROR',
    );
  }
  const mime = match[1].toLowerCase();
  const ext = mime.includes('webm')
    ? 'webm'
    : mime.includes('wav')
      ? 'wav'
      : mime.includes('ogg')
        ? 'ogg'
        : mime.includes('m4a') || mime.includes('mp4')
          ? 'm4a'
          : 'mp3';
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.byteLength === 0 || buffer.byteLength > 24 * 1024 * 1024) {
    throw new AppError('Voice recording must be between 1 byte and 24 MB.', 400, 'VALIDATION_ERROR');
  }
  return { ext, mimeType: mime === 'video/webm' ? 'audio/webm' : mime, buffer };
}

export async function processRecordedStudioVoice(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  topic: string;
  postType: 'Reel' | 'Long_Video';
  audioDataUrl: string;
}) {
  const cleanTopic = params.topic.trim();
  if (!cleanTopic) {
    throw new AppError('Topic is required before recording voiceover.', 400, 'VALIDATION_ERROR');
  }
  assertContentPolicyAllowed({ topic: cleanTopic });

  const ws = await resolveTenantWorkspace(params.tenantId, params.workspaceId);
  if (!ws) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  // Fair-use daily transcription guard prevents repeated unqueued STT loops
  const sub = await Subscription.findOne({ tenantId: params.tenantId }).lean();
  const planCode = sub && sub.status === 'active' ? sub.planCode : 'free';
  const dailySttLimit =
    planCode === 'free' ? 6 : planCode === 'starter' ? 15 : 40;
  const dateKey = new Date().toISOString().slice(0, 10);
  const sttRl = await consumeRateLimit(
    `studio:voice-stt:${params.tenantId}:${dateKey}`,
    dailySttLimit,
    86_400,
  );
  if (!sttRl.allowed) {
    throw new AppError(
      `Daily voice cleanup & transcription limit reached (${dailySttLimit}/day). Switch to AI Voice or retry tomorrow.`,
      429,
      'RATE_LIMITED',
      { retryAfterSeconds: sttRl.retryAfterSeconds },
    );
  }

  const decoded = decodeAudioDataUrl(params.audioDataUrl);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-stt-'));
  const rawInputPath = path.join(tempDir, `raw-voice.${decoded.ext}`);
  const audioFilename = `studio-voice-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.mp3`;
  const cleanedPath = path.join(UPLOADS_AUDIOS_DIR, audioFilename);

  try {
    await fs.writeFile(rawInputPath, decoded.buffer);
    const cleaned = await cleanRecordedVoiceAudio({
      inputPath: rawInputPath,
      outputPath: cleanedPath,
    });
    const cleanedBuffer = await fs.readFile(cleaned.outputPath);
    const stored = await uploadMediaToObjectStorage({
      filePath: cleaned.outputPath,
      key: `audios/${audioFilename}`,
      contentType: 'audio/mpeg',
    });

    const stt = await transcribeAudioWithGemini({
      audioBuffer: cleanedBuffer,
      mimeType: 'audio/mp3',
      topic: cleanTopic,
      isLongVideo: params.postType === 'Long_Video',
    });

    assertContentPolicyAllowed({
      topic: cleanTopic,
      caption: stt.transcript,
    });

    await recordAiCostTelemetry({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: ws._id.toString(),
      postType: params.postType,
      action: 'studio_voice_stt_clean',
      topic: cleanTopic,
      creditsCharged: 0,
      items: [
        {
          component: 'stt',
          provider: stt.provider,
          model: stt.model,
          units: Math.max(1, Math.round(cleaned.durationSec)),
          unitLabel: 'sec',
          costUsd: stt.estimatedCostUsd,
          isEstimated: true,
        },
      ],
    }).catch(() => undefined);

    return {
      audioUrl: stored.url,
      audioPath: stored.filePath,
      durationSec: Math.round(cleaned.durationSec * 10) / 10,
      transcript: stt.transcript,
      suggestedCaption: stt.suggestedCaption,
      scenes: stt.scenes,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function planStudioVideoScript(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  postType: 'Reel' | 'Long_Video';
  topic: string;
  instructions?: string;
  visualMode: VideoVisualMode;
}) {
  const cleanTopic = params.topic.trim();
  if (!cleanTopic) {
    throw new AppError('Topic is required', 400, 'VALIDATION_ERROR');
  }
  assertContentPolicyAllowed({ topic: cleanTopic, instructions: params.instructions });

  const ws = await resolveTenantWorkspace(params.tenantId, params.workspaceId);
  if (!ws) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  const brain = await resolveWorkspaceBrainContent(ws, { tenantId: params.tenantId });

  if (params.postType === 'Reel') {
    const motion = await generateMotionGraphicsScript({
      brainContent: brain.content,
      topic: cleanTopic,
      instructions: params.instructions,
    });
    await recordAiCostTelemetry({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: ws._id.toString(),
      postType: 'Reel',
      action: 'studio_reel_plan_script',
      topic: cleanTopic,
      creditsCharged: 0,
      items: [
        {
          component: 'llm',
          provider: 'openrouter',
          model: '',
          units: 1,
          unitLabel: 'plan',
          costUsd: 0.0002,
          isEstimated: true,
        },
      ],
    }).catch(() => undefined);

    const needsAiVisualPrompts =
      params.visualMode === 'ai_images' ||
      params.visualMode === 'hybrid' ||
      params.visualMode === 'hyperframes_motion';
    const missingPromptIndices: number[] = [];
    if (needsAiVisualPrompts) {
      motion.motionScenes.forEach((sc, idx) => {
        if (!hasUsableEnglishVisualPrompt(sc.visualPrompt)) {
          missingPromptIndices.push(idx);
        }
      });
    }

    const repairedPromptsByIdx = new Map<number, string>();
    if (missingPromptIndices.length > 0) {
      const generatedPrompts = await generateVideoSceneVisualPrompts({
        postType: 'Reel',
        brainContent: brain.content,
        topic: cleanTopic,
        beats: missingPromptIndices.map((idx) => {
          const sc = motion.motionScenes[idx];
          return `${sc.headline || ''}: ${sc.narration || sc.subtext || cleanTopic}`;
        }),
      });
      missingPromptIndices.forEach((sceneIdx, pos) => {
        if (generatedPrompts[pos]) {
          repairedPromptsByIdx.set(sceneIdx, generatedPrompts[pos]);
        }
      });
    }

    return {
      caption: motion.caption,
      voiceoverScript: motion.voiceoverScript,
      scenes: motion.motionScenes.map((sc, idx) => {
        const dir = direct3dSceneBeat(
          `${sc.narration || ''} ${sc.headline || ''}`,
          idx,
          motion.motionScenes.length,
        );
        const resolvedVisualPrompt = hasUsableEnglishVisualPrompt(sc.visualPrompt)
          ? sc.visualPrompt!
          : repairedPromptsByIdx.get(idx) || sc.subtext || sc.headline;
        return {
          headline: sc.headline,
          visualPrompt: resolvedVisualPrompt,
          narration: sc.narration,
          durationSec: sc.durationSec || 5,
          mediaKind:
            params.visualMode === '2d_animation' ||
            params.visualMode === '3d_presenter' ||
            params.visualMode === 'hyperframes_motion'
              ? ('2d' as const)
              : ('ai_image' as const),
          presetCharacterId: 'guide-explaining',
          sceneVisualId: sc.sceneVisualId,
          characterId: dir.characterId,
          emotion: dir.emotion,
          gesture: dir.gesture,
          framing: dir.framing,
          side: dir.side,
        };
      }),
    };
  }

  const plan = await generatePostPlan({
    brainContent: brain.content,
    postType: 'Long_Video',
    topic: cleanTopic,
    instructions: params.instructions,
  });

  await recordAiCostTelemetry({
    tenantId: params.tenantId,
    userId: params.userId,
    workspaceId: ws._id.toString(),
    postType: 'Long_Video',
    action: 'studio_long_plan_script',
    topic: cleanTopic,
    creditsCharged: 0,
    items: [
      {
        component: 'llm',
        provider: plan.provider,
        model: plan.model || '',
        units: 1,
        unitLabel: 'plan',
        costUsd: 0.0004,
        isEstimated: true,
      },
    ],
  }).catch(() => undefined);

  const usedIds = new Set<string>();
  const rawLongScenes = plan.scenes || [];
  const scenes = rawLongScenes.map((sc, idx) => {
    const matched = matchFinanceSceneForText(sc.narration || sc.visualPrompt || cleanTopic, idx, usedIds);
    const dir = direct3dSceneBeat(
      sc.narration || sc.visualPrompt || cleanTopic,
      idx,
      rawLongScenes.length,
    );
    return {
      headline: `Scene ${idx + 1}`,
      visualPrompt: sc.visualPrompt,
      narration: sc.narration,
      durationSec: sc.durationSec || 18,
      mediaKind:
        params.visualMode === '2d_animation' ||
        params.visualMode === '3d_presenter' ||
        params.visualMode === 'hyperframes_motion'
          ? ('2d' as const)
          : ('ai_image' as const),
      presetCharacterId: 'guide-explaining',
      sceneVisualId: matched.sceneVisualId,
      characterId: dir.characterId,
      emotion: dir.emotion,
      gesture: dir.gesture,
      framing: dir.framing,
      side: dir.side,
    };
  });

  return {
    caption: plan.caption,
    voiceoverScript: plan.voiceoverScript || plan.caption,
    scenes,
  };
}

export async function uploadEphemeralStudioVideoMedia(params: {
  mediaKind: 'image' | 'clip';
  mimeType: string;
  buffer: Buffer;
}): Promise<{ mediaUrl: string; mediaPath: string; mediaKind: 'image' | 'clip'; durationSec?: number }> {
  if (params.buffer.byteLength === 0) {
    throw new AppError('Empty file upload', 400, 'VALIDATION_ERROR');
  }
  const maxBytes = params.mediaKind === 'clip' ? 30 * 1024 * 1024 : 5 * 1024 * 1024;
  if (params.buffer.byteLength > maxBytes) {
    throw new AppError(
      params.mediaKind === 'clip'
        ? 'B-roll video clip must be 30 MB or smaller.'
        : 'Custom studio image must be 5 MB or smaller.',
      400,
      'VALIDATION_ERROR',
    );
  }

  const cleanMime = params.mimeType.split(';')[0].trim().toLowerCase();
  const ext =
    params.mediaKind === 'clip'
      ? cleanMime.includes('webm')
        ? 'webm'
        : cleanMime.includes('quicktime')
          ? 'mov'
          : 'mp4'
      : cleanMime.includes('jpeg') || cleanMime.includes('jpg')
        ? 'jpg'
        : cleanMime.includes('webp')
          ? 'webp'
          : 'png';

  const filename = `eph-${params.mediaKind}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
  await fs.mkdir(UPLOADS_TEMP_DIR, { recursive: true });
  const localPath = path.join(UPLOADS_TEMP_DIR, filename);
  await fs.writeFile(localPath, params.buffer);

  let durationSec: number | undefined;
  if (params.mediaKind === 'clip') {
    durationSec = await probeVideoClipDurationSec(localPath).catch(() => 0);
    if (durationSec > 18) {
      await fs.rm(localPath, { force: true }).catch(() => undefined);
      throw new AppError(
        `B-roll clip is ${durationSec.toFixed(1)}s. Please trim clips to 2–15 seconds before uploading.`,
        400,
        'VALIDATION_ERROR',
      );
    }
  }

  const stored = await uploadMediaToObjectStorage({
    filePath: localPath,
    key: `temp/${filename}`,
    contentType: cleanMime || (params.mediaKind === 'clip' ? 'video/mp4' : 'image/png'),
  });

  return {
    mediaUrl: stored.url,
    mediaPath: stored.filePath,
    mediaKind: params.mediaKind,
    ...(durationSec ? { durationSec: Math.round(durationSec * 10) / 10 } : {}),
  };
}

export async function estimateStudioVideoCredits(params: {
  tenantId: string;
  workspaceId: string;
  postType: 'Reel' | 'Long_Video';
  voiceSource: VideoVoiceSource;
  voiceoverScript?: string;
  scenes: StudioVideoSceneInput[];
}) {
  const [ws, settings, walletSummary] = await Promise.all([
    resolveTenantWorkspace(params.tenantId, params.workspaceId),
    getEffectiveAiPlatformSettings(),
    getTenantCreditWallet(params.tenantId),
  ]);
  const voiceOverride = await resolveWorkspaceVoiceOverride(ws, params.postType);
  const effectiveProvider = voiceOverride?.ttsProvider || getAvailableTtsProvider();
  const isPaidVoice =
    params.voiceSource === 'ai' && effectiveProvider === 'zeotool';

  const cp = settings.creditPricing;
  const aiImageScenes = params.scenes.filter((s) => s.mediaKind === 'ai_image').length;
  const isRecordedVoice = params.voiceSource === 'recorded';
  const words = (params.voiceoverScript || '').trim().split(/\s+/).filter(Boolean).length;
  const mins = Math.max(1, Math.ceil(words / 145));

  let baseCredits = params.postType === 'Long_Video' ? cp.longVideoBase : cp.reel2dBase;
  if (isPaidVoice) {
    if (params.postType === 'Long_Video') {
      baseCredits += mins * cp.longVideoPaidVoicePerMin;
    } else {
      baseCredits += cp.reelPaidVoiceExtra;
    }
  } else if (isRecordedVoice) {
    // Recorded mic audio goes through FFmpeg denoising & AI auto-sync
    baseCredits += params.postType === 'Long_Video' ? Math.max(1, Math.ceil(mins / 3)) : 1;
  }
  const imageCredits = aiImageScenes * cp.imageGenerate;
  const totalCredits = Math.max(1, baseCredits + imageCredits);

  return {
    creditsNeeded: totalCredits,
    isPaidVoice,
    voiceProvider: params.voiceSource === 'recorded' ? 'recorded' : effectiveProvider,
    aiImageScenes,
    wallet: {
      subscriptionCredits: walletSummary.wallet.subscriptionCredits || 0,
      topupCredits: walletSummary.wallet.topupCredits || 0,
      totalBalance: walletSummary.totalBalance,
    },
  };
}

export async function queueStudioVideoJob(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  channelIds: string[];
  postType: 'Reel' | 'Long_Video';
  topic: string;
  caption: string;
  voiceSource: VideoVoiceSource;
  customAudioPath?: string;
  customAudioUrl?: string;
  voiceoverScript?: string;
  visualMode: VideoVisualMode;
  character3dId?: Character3dId;
  scenes: StudioVideoSceneInput[];
  resolution?: LongVideoResolution;
  subtitleStyle?: LongVideoSubtitleStyle;
  subtitlePosition?: ReelSubtitlePosition;
  backdropTheme?: ReelMotionBackdropTheme;
  templateId?: HyperFramesTemplateId;
  musicPreset?: ReelMusicPreset;
  logoUrl?: string;
  logoPath?: string;
  publishNow: boolean;
  scheduledTime?: Date;
}) {
  const cleanTopic = params.topic.trim();
  if (!cleanTopic) {
    throw new AppError('Topic is required', 400, 'VALIDATION_ERROR');
  }
  if (!Array.isArray(params.scenes) || params.scenes.length === 0) {
    throw new AppError('At least one visual scene is required.', 400, 'VALIDATION_ERROR');
  }
  if (params.voiceSource === 'recorded' && !params.customAudioPath && !params.customAudioUrl) {
    throw new AppError('Recorded voice audio is missing.', 400, 'VALIDATION_ERROR');
  }
  if (params.voiceSource === 'ai' && !params.voiceoverScript?.trim()) {
    throw new AppError('Voiceover script is required for AI voice generation.', 400, 'VALIDATION_ERROR');
  }

  // Hybrid custom upload caps per Video
  const customImagesCount = params.scenes.filter((s) => s.mediaKind === 'custom_image').length;
  const customClipsCount = params.scenes.filter((s) => s.mediaKind === 'custom_clip').length;
  if (params.postType === 'Reel') {
    if (customImagesCount > 10) {
      throw new AppError('Reels support up to 10 custom image uploads per render.', 400, 'VALIDATION_ERROR');
    }
    if (customClipsCount > 6) {
      throw new AppError('Reels support up to 6 B-roll video clips per render.', 400, 'VALIDATION_ERROR');
    }
  } else {
    if (customImagesCount > 30) {
      throw new AppError('Long Video supports up to 30 custom image uploads per render.', 400, 'VALIDATION_ERROR');
    }
    if (customClipsCount > 15) {
      throw new AppError('Long Video supports up to 15 B-roll video clips per render.', 400, 'VALIDATION_ERROR');
    }
  }

  assertContentPolicyAllowed({
    topic: cleanTopic,
    caption: params.caption,
    script: params.voiceoverScript,
  });

  const est = await estimateStudioVideoCredits({
    tenantId: params.tenantId,
    workspaceId: params.workspaceId,
    postType: params.postType,
    voiceSource: params.voiceSource,
    voiceoverScript: params.voiceoverScript,
    scenes: params.scenes,
  });

  const debitKey = `studio-vid:${params.tenantId}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
  await debitTenantCredits({
    tenantId: params.tenantId,
    userId: params.userId,
    amount: est.creditsNeeded,
    action: `studio_${params.postType.toLowerCase()}_queue`,
    idempotencyKey: debitKey,
    referenceType: params.postType,
    description: `Queued ${params.postType} Studio render (${params.visualMode}): ${cleanTopic.slice(0, 50)}`,
  });

  const safeCustomAudioPath = params.customAudioPath?.trim()
    ? await assertSafeLocalMediaPath(params.customAudioPath)
    : undefined;
  const safeCustomAudioUrl = params.customAudioUrl?.trim()
    ? params.customAudioUrl.trim()
    : undefined;
  if (
    safeCustomAudioUrl &&
    !resolveManagedMediaLocalPath(undefined, safeCustomAudioUrl, { allowTemp: true }) &&
    !isPublicHttpUrlSyntax(safeCustomAudioUrl)
  ) {
    throw new AppError('Invalid customAudioUrl', 400, 'VALIDATION_ERROR');
  }

  const sanitizedScenes: StudioVideoSceneInput[] = [];
  for (const sc of params.scenes) {
    const safeClipPath = sc.customClipPath?.trim()
      ? await assertSafeLocalMediaPath(sc.customClipPath)
      : undefined;
    const safeImagePath = sc.customImagePath?.trim()
      ? await assertSafeLocalMediaPath(sc.customImagePath)
      : undefined;
    const safeClipUrl = sc.customClipUrl?.trim() || undefined;
    if (
      safeClipUrl &&
      !resolveManagedMediaLocalPath(undefined, safeClipUrl, { allowTemp: true }) &&
      !isPublicHttpUrlSyntax(safeClipUrl)
    ) {
      throw new AppError('Invalid customClipUrl', 400, 'VALIDATION_ERROR');
    }
    const safeImageUrl = sc.customImageUrl?.trim() || undefined;
    if (
      safeImageUrl &&
      !resolveManagedMediaLocalPath(undefined, safeImageUrl, { allowTemp: true }) &&
      !isPublicHttpUrlSyntax(safeImageUrl)
    ) {
      throw new AppError('Invalid customImageUrl', 400, 'VALIDATION_ERROR');
    }
    sanitizedScenes.push({
      ...sc,
      customClipPath: safeClipPath,
      customClipUrl: safeClipUrl,
      customImagePath: safeImagePath,
      customImageUrl: safeImageUrl,
    });
  }

  const safeLogoPath = params.logoPath?.trim()
    ? await assertSafeLocalMediaPath(params.logoPath)
    : undefined;
  const safeLogoUrl = params.logoUrl?.trim() || undefined;
  if (
    safeLogoUrl &&
    !resolveManagedMediaLocalPath(undefined, safeLogoUrl, { allowTemp: true }) &&
    !isPublicHttpUrlSyntax(safeLogoUrl)
  ) {
    throw new AppError('Invalid logoUrl', 400, 'VALIDATION_ERROR');
  }

  const studioPayload: QueuedStudioVideoPayload = {
    visualMode: params.visualMode,
    ...(params.visualMode === '3d_presenter'
      ? { character3dId: params.character3dId || 'mentor-3d' }
      : {}),
    voiceSource: params.voiceSource,
    customAudioPath: safeCustomAudioPath,
    customAudioUrl: safeCustomAudioUrl,
    voiceoverScript: params.voiceoverScript,
    scenes: sanitizedScenes,
    resolution: params.resolution,
    subtitleStyle: params.subtitleStyle,
    subtitlePosition: params.subtitlePosition,
    backdropTheme: params.backdropTheme,
    templateId: params.templateId,
    musicPreset: params.musicPreset,
    logoPath: safeLogoPath,
    logoUrl: safeLogoUrl,
    creditDebitKey: debitKey,
    creditsCharged: est.creditsNeeded,
  };

  try {
    const jobs = await scheduleBulkInAppPosts({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: params.workspaceId,
      channelIds: params.channelIds,
      items: [
        {
          postType: params.postType,
          topic: cleanTopic,
          caption: params.caption.trim() || cleanTopic,
          scheduledTime: params.publishNow ? new Date() : params.scheduledTime || new Date(),
          studioPayload: studioPayload as unknown as Record<string, unknown>,
        },
      ],
    });
    const updatedWallet = await getTenantCreditWallet(params.tenantId);
    return {
      jobs,
      creditsCharged: est.creditsNeeded,
      wallet: {
        subscriptionCredits: updatedWallet.wallet.subscriptionCredits || 0,
        topupCredits: updatedWallet.wallet.topupCredits || 0,
        totalBalance: updatedWallet.totalBalance,
      },
    };
  } catch (err) {
    await refundTenantCredits({
      tenantId: params.tenantId,
      userId: params.userId,
      originalIdempotencyKey: debitKey,
      reason: `Auto-refunded ${est.creditsNeeded} credit(s) after queue rejection.`,
    }).catch(() => undefined);
    throw err;
  }
}

async function resolveLocalFileForHybridAsset(params: {
  filePath?: string;
  fileUrl?: string;
  fallbackPath: string;
}): Promise<string> {
  const managedPath = resolveManagedMediaLocalPath(params.filePath, params.fileUrl, {
    allowTemp: true,
  });
  if (managedPath) {
    const safePath = await assertSafeLocalMediaPath(managedPath).catch(() => null);
    if (safePath) {
      const exists = await fs
        .access(safePath)
        .then(() => true)
        .catch(() => false);
      if (exists) return safePath;
    }
  }
  if (params.fileUrl && (params.fileUrl.startsWith('http://') || params.fileUrl.startsWith('https://'))) {
    const res = await safeFetchExternalUrl(params.fileUrl, {
      signal: AbortSignal.timeout(45_000),
    });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      await fs.writeFile(params.fallbackPath, buf);
      return params.fallbackPath;
    }
  }
  throw new AppError('Could not load uploaded studio media asset for background render', 400, 'VALIDATION_ERROR');
}

/**
 * Executes a background-queued `Reel` or `Long_Video` created from Creative Studio v2.
 * Supports recorded audio OR AI TTS + 2D Animation, AI Images, or Hybrid Custom/B-Roll clips.
 */
export async function executeQueuedVideoStudioJob(params: {
  job: IPostLog;
  workspace: IWorkspaceConfig | null;
  brainContent: string;
  voiceOverride?: TtsOverrideConfig;
}): Promise<{
  caption: string;
  mediaPath: string;
  mediaUrl: string;
  usedImageModel: string;
  usedTtsProvider: string;
  usedTtsVoice: string;
  generationCostUsd: number;
  costIsEstimated: boolean;
}> {
  const payload = params.job.studioPayload as unknown as QueuedStudioVideoPayload;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-studio-bg-'));
  const cleanUpLocalPaths: string[] = [];

  try {
    const postType: PostType = params.job.postType;
    const isLong = postType === 'Long_Video';
    const aspectRatio = isLong ? '16:9' : '9:16';
    const is2dFastReel =
      !isLong &&
      payload.visualMode === '2d_animation' &&
      payload.voiceSource === 'ai';

    // 1. Resolve voiceover audio (per-scene exact-sync TTS for multi-scene AI studio videos)
    let audioPath = '';
    let usedTtsProvider = payload.voiceSource === 'recorded' ? 'recorded' : '';
    let usedTtsVoice = payload.voiceSource === 'recorded' ? 'user-mic' : '';
    let exactTimings: Array<{ startSec: number; endSec: number }> | undefined;
    let voiceDuration = 0;

    if (payload.voiceSource === 'recorded') {
      audioPath = await resolveLocalFileForHybridAsset({
        filePath: payload.customAudioPath,
        fileUrl: payload.customAudioUrl,
        fallbackPath: path.join(tempDir, 'recorded-voice.mp3'),
      });
      const safeManagedAudio = resolveManagedMediaLocalPath(payload.customAudioPath, undefined, {
        allowTemp: true,
      });
      if (safeManagedAudio) {
        cleanUpLocalPaths.push(safeManagedAudio);
      }
      voiceDuration = await getAudioDurationSec(audioPath);
    } else if (is2dFastReel) {
      // renderMotionGraphicsReelAsset synthesizes & trims audio per scene internally
      const script = payload.voiceoverScript?.trim() || params.job.generatedContent || params.job.topic;
      audioPath = path.join(tempDir, 'tts-voice.mp3');
      const ttsRes = await synthesizeSpeech(script, audioPath, params.voiceOverride);
      usedTtsProvider = ttsRes.provider;
      usedTtsVoice = ttsRes.voice || '';
      voiceDuration = await getAudioDurationSec(audioPath);
    } else {
      const hasPerSceneNarration =
        Array.isArray(payload.scenes) &&
        payload.scenes.length > 0 &&
        payload.scenes.every((sc) => Boolean((sc.narration || sc.headline || '').trim()));

      if (hasPerSceneNarration) {
        const sceneAudioPaths: string[] = [];
        const rawClipDurations: number[] = [];

        for (let idx = 0; idx < payload.scenes.length; idx += 1) {
          const sc = payload.scenes[idx];
          const sceneText = (sc.narration?.trim() || sc.headline?.trim() || params.job.topic).trim();
          const rawPath = path.join(tempDir, `tts-scene-${idx}-raw.mp3`);
          const trimmedPath = path.join(tempDir, `tts-scene-${idx}.mp3`);

          const ttsRes = await synthesizeSpeech(sceneText, rawPath, params.voiceOverride);
          if (!usedTtsProvider) {
            usedTtsProvider = ttsRes.provider;
          }
          if (!usedTtsVoice && ttsRes.voice) {
            usedTtsVoice = ttsRes.voice;
          }

          const finalSceneAudio = await trimSpeechClipAudio({
            inputPath: rawPath,
            outputPath: trimmedPath,
            expectedText: sceneText,
          }).catch(() => rawPath);

          const clipDur = Math.max(1.2, await getAudioDurationSec(finalSceneAudio));
          sceneAudioPaths.push(finalSceneAudio);
          rawClipDurations.push(clipDur);
        }

        if (sceneAudioPaths.length === 1) {
          audioPath = sceneAudioPaths[0];
          voiceDuration = await getAudioDurationSec(audioPath);
          exactTimings = [{ startSec: 0, endSec: Number(voiceDuration.toFixed(3)) }];
        } else {
          audioPath = path.join(tempDir, 'tts-voice.mp3');
          await concatAudioClips({
            audioPaths: sceneAudioPaths,
            outputPath: audioPath,
          });
          voiceDuration = await getAudioDurationSec(audioPath);
          const rawSum = rawClipDurations.reduce((sum, val) => sum + val, 0);
          const scale = rawSum > 0 && voiceDuration > 0 ? voiceDuration / rawSum : 1;
          let cursor = 0;
          exactTimings = rawClipDurations.map((clipDur, idx) => {
            const startSec = Number(cursor.toFixed(3));
            cursor =
              idx === rawClipDurations.length - 1
                ? voiceDuration
                : Math.min(voiceDuration, cursor + clipDur * scale);
            return {
              startSec,
              endSec: Number(Math.max(startSec + 0.5, cursor).toFixed(3)),
            };
          });
        }
      } else {
        const script = payload.voiceoverScript?.trim() || params.job.generatedContent || params.job.topic;
        audioPath = path.join(tempDir, 'tts-voice.mp3');
        const ttsRes = await synthesizeSpeech(script, audioPath, params.voiceOverride);
        usedTtsProvider = ttsRes.provider;
        usedTtsVoice = ttsRes.voice || '';
        voiceDuration = await getAudioDurationSec(audioPath);
      }
    }

    // 2. If Reel + pure 2D Animation + AI Voice (default Motion Graphics Reel Studio)
    if (is2dFastReel) {
      const usedSceneIds = new Set<string>();
      const rendered = await renderMotionGraphicsReelAsset({
        voiceoverScript: payload.voiceoverScript || params.job.topic,
        voiceOverride: params.voiceOverride,
        backdropTheme: payload.backdropTheme,
        scenes: payload.scenes.map((sc, idx) => {
          const matched = matchFinanceSceneForText(sc.narration || sc.headline || '', idx, usedSceneIds);
          return {
            headline: sc.headline || `Point ${idx + 1}`,
            subtext: sc.visualPrompt,
            narration: sc.narration || sc.headline || '',
            durationSec: sc.durationSec || Math.max(4, voiceDuration / Math.max(1, payload.scenes.length)),
            presetCharacterId: sc.presetCharacterId || 'guide-explaining',
            sceneVisualId: sc.sceneVisualId || matched.sceneVisualId,
            visualEffect: matched.visualEffect,
            visualMotion: sc.visualMotion || (idx % 2 === 0 ? 'zoom_in' : 'zoom_out'),
            visualEnterFrom:
              sc.enterDirection || (idx % 3 === 0 ? 'bottom' : idx % 3 === 1 ? 'right' : 'left'),
            charEnterFrom: sc.enterDirection || (idx % 2 === 0 ? 'bottom' : 'right'),
          };
        }),
      });
      return {
        caption: params.job.generatedContent || params.job.topic,
        mediaPath: rendered.mediaPath,
        mediaUrl: rendered.mediaUrl,
        usedImageModel: '',
        usedTtsProvider,
        usedTtsVoice,
        generationCostUsd:
          usedTtsProvider === 'edge-tts' || usedTtsProvider === 'kokoro' ? 0 : 0.005,
        costIsEstimated: true,
      };
    }

    // 3. Build HyperFrames / Hybrid / AI Images / Recorded-Audio Timeline Clips
    const clipSpecs: HybridSceneClipSpec[] = [];
    const hfScenes: HyperFramesMotionSceneInput[] = [];
    let totalImgCostUsd = 0;
    let usedImgModel = '';
    const usedIds = new Set<string>();

    // Pre-repair any ai_image scene whose visualPrompt lacks usable English description
    // (e.g. Bengali tagline passed in queued payloads or edited by user) so diffusion never collapses to generic portraits.
    const resolveSceneMediaKind = (sc: StudioVideoSceneInput) =>
      sc.mediaKind ||
      (payload.visualMode === '2d_animation' ||
      payload.visualMode === '3d_presenter' ||
      payload.visualMode === 'hyperframes_motion'
        ? '2d'
        : 'ai_image');

    const aiRepairIndices: number[] = [];
    payload.scenes.forEach((sc, idx) => {
      if (resolveSceneMediaKind(sc) === 'ai_image' && !hasUsableEnglishVisualPrompt(sc.visualPrompt)) {
        aiRepairIndices.push(idx);
      }
    });
    const repairedScenePrompts = new Map<number, string>();
    if (aiRepairIndices.length > 0) {
      const generated = await generateVideoSceneVisualPrompts({
        postType: isLong ? 'Long_Video' : 'Reel',
        brainContent: params.brainContent?.trim() || params.job.topic,
        topic: params.job.topic,
        beats: aiRepairIndices.map((idx) => {
          const sc = payload.scenes[idx];
          return `${sc.headline || ''} — ${sc.narration || sc.visualPrompt || params.job.topic}`;
        }),
      });
      aiRepairIndices.forEach((sceneIdx, pos) => {
        if (generated[pos]) {
          repairedScenePrompts.set(sceneIdx, generated[pos]);
        }
      });
    }

    const resolveAiImagePrompt = (sc: StudioVideoSceneInput, idx: number): string => {
      const candidate = hasUsableEnglishVisualPrompt(sc.visualPrompt)
        ? sc.visualPrompt!.trim()
        : repairedScenePrompts.get(idx) || sc.visualPrompt || `${params.job.topic} scene ${idx + 1}`;
      return /\bArt direction:/i.test(candidate)
        ? candidate
        : enhanceVisualPromptWithArtDirection({ basePrompt: candidate });
    };

    for (let idx = 0; idx < payload.scenes.length; idx += 1) {
      const sc = payload.scenes[idx];
      const measuredDur = exactTimings?.[idx]
        ? exactTimings[idx].endSec - exactTimings[idx].startSec
        : undefined;
      const dur = Math.max(
        1.5,
        measuredDur ?? (Number(sc.durationSec) || voiceDuration / Math.max(1, payload.scenes.length)),
      );
      const kind = resolveSceneMediaKind(sc);

      let presenterImagePath: string | undefined;
      if (sc.presetCharacterId && sc.presetCharacterId !== 'none') {
        const safeChar = sc.presetCharacterId.replace(/[^a-zA-Z0-9_-]/g, '');
        if (safeChar) {
          const candidateChar = path.resolve(process.cwd(), 'assets', 'characters', `${safeChar}.png`);
          try {
            await fs.access(candidateChar);
            presenterImagePath = candidateChar;
          } catch {
            presenterImagePath = undefined;
          }
        }
      }

      const pushHfScene = (extra: { imagePath?: string; clipPath?: string; mediaKind?: '2d' | 'ai_image' | 'custom_image' | 'custom_clip' }) => {
        hfScenes.push({
          index: idx,
          headline: sc.headline || `Point ${idx + 1}`,
          narration: sc.narration || sc.headline || '',
          durationSec: dur,
          mediaKind: extra.mediaKind || kind,
          imagePath: extra.imagePath,
          clipPath: extra.clipPath,
          presenterImagePath,
          visualMotion: sc.visualMotion,
          enterDirection: sc.enterDirection,
          sfxKind: sc.sfxKind,
        });
      };

      if (kind === 'custom_clip' && (sc.customClipPath || sc.customClipUrl)) {
        const resolved = await resolveLocalFileForHybridAsset({
          filePath: sc.customClipPath,
          fileUrl: sc.customClipUrl,
          fallbackPath: path.join(tempDir, `broll-${idx}.mp4`),
        });
        const managedClip = resolveManagedMediaLocalPath(sc.customClipPath, undefined, {
          allowTemp: true,
        });
        if (managedClip && managedClip.includes(`${path.sep}temp${path.sep}`)) {
          cleanUpLocalPaths.push(managedClip);
        }
        clipSpecs.push({ kind: 'video', filePath: resolved, durationSec: dur });
        pushHfScene({ clipPath: resolved, mediaKind: 'custom_clip' });
      } else if (kind === 'custom_image' && (sc.customImagePath || sc.customImageUrl)) {
        const resolved = await resolveLocalFileForHybridAsset({
          filePath: sc.customImagePath,
          fileUrl: sc.customImageUrl,
          fallbackPath: path.join(tempDir, `cimg-${idx}.png`),
        });
        const managedImg = resolveManagedMediaLocalPath(sc.customImagePath, undefined, {
          allowTemp: true,
        });
        if (managedImg && managedImg.includes(`${path.sep}temp${path.sep}`)) {
          cleanUpLocalPaths.push(managedImg);
        }
        clipSpecs.push({ kind: 'image', filePath: resolved, durationSec: dur });
        pushHfScene({ imagePath: resolved, mediaKind: 'custom_image' });
      } else if (kind === '2d') {
        const strictMatched = matchFinanceSceneStrict(
          `${params.job.topic} ${sc.narration || ''} ${sc.visualPrompt || ''}`,
          idx,
          usedIds,
        );
        const sceneId = sc.sceneVisualId || strictMatched.sceneVisualId;
        const allowFinanceArt =
          payload.visualMode !== '3d_presenter' || Boolean(sc.sceneVisualId) || strictMatched.matched;
        const assetPath = allowFinanceArt ? resolveFinanceSceneAssetPath(sceneId) : undefined;
        if (assetPath) {
          clipSpecs.push({
            kind: 'image',
            filePath: assetPath,
            durationSec: dur,
            containCard: payload.visualMode === '3d_presenter',
          });
          pushHfScene({ imagePath: assetPath, mediaKind: '2d' });
        } else if (payload.visualMode === '3d_presenter') {
          const neutralPath = path.join(tempDir, `studio-3d-bg-${idx}.png`);
          await generateNeutralStudioBackdropPng(neutralPath, idx);
          clipSpecs.push({ kind: 'image', filePath: neutralPath, durationSec: dur });
          pushHfScene({ imagePath: neutralPath, mediaKind: '2d' });
        } else if (payload.visualMode === 'hyperframes_motion') {
          const fallbackGraphic = resolveFinanceSceneAssetPath(`fin-${String((idx % 80) + 1).padStart(2, '0')}`);
          if (fallbackGraphic) {
            clipSpecs.push({ kind: 'image', filePath: fallbackGraphic, durationSec: dur, containCard: true });
          }
          pushHfScene({ imagePath: fallbackGraphic, mediaKind: '2d' });
        } else {
          const outImg = path.join(tempDir, `fallback-2d-${idx}.png`);
          const gen = await generateImage({
            prompt: resolveAiImagePrompt(sc, idx),
            aspectRatio,
            outputFilePath: outImg,
            fallbackTopic: params.job.topic,
          });
          totalImgCostUsd += gen.costUsd ?? 0;
          usedImgModel = usedImgModel || gen.model || '';
          clipSpecs.push({ kind: 'image', filePath: outImg, durationSec: dur });
          pushHfScene({ imagePath: outImg, mediaKind: 'ai_image' });
        }
      } else {
        const outImg = path.join(tempDir, `ai-scene-${idx}.png`);
        const gen = await generateImage({
          prompt: resolveAiImagePrompt(sc, idx),
          aspectRatio,
          outputFilePath: outImg,
          fallbackTopic: params.job.topic,
        });
        totalImgCostUsd += gen.costUsd ?? 0;
        usedImgModel = usedImgModel || gen.model || '';
        clipSpecs.push({ kind: 'image', filePath: outImg, durationSec: dur });
        pushHfScene({ imagePath: outImg, mediaKind: 'ai_image' });
      }
    }

    const filename = `${isLong ? 'video' : 'reel'}-studio-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.mp4`;
    const subDir = isLong ? 'videos' : 'reels';
    const outPath = path.resolve(process.cwd(), 'uploads', subDir, filename);

    const is3dPresenter = payload.visualMode === '3d_presenter';
    const fallbackCharId = normalizeCharacter3dId(payload.character3dId);
    const character3dSpec = is3dPresenter
      ? {
          characterId: fallbackCharId,
          sceneStates: payload.scenes.map((sc, idx) => {
            const dir = direct3dSceneBeat(
              `${sc.narration || ''} ${sc.headline || ''} ${sc.visualPrompt || ''}`,
              idx,
              payload.scenes.length,
            );
            const emotion: Character3dEmotion = sc.emotion || dir.emotion;
            const framing: Character3dFraming =
              sc.framing === 'stage' ||
              sc.framing === 'closeup' ||
              sc.framing === 'pip' ||
              sc.framing === 'cutaway'
                ? sc.framing
                : dir.framing;
            const side: Character3dSide =
              sc.side === 'center' || sc.side === 'left' || sc.side === 'right'
                ? sc.side
                : framing === 'stage' || framing === 'closeup'
                  ? 'center'
                  : dir.side;
            return {
              characterId: sc.characterId ? normalizeCharacter3dId(sc.characterId) : dir.characterId,
              emotion,
              framing,
              side,
              headline: sc.headline,
              subtext: sc.visualPrompt,
              narration: sc.narration,
            };
          }),
        }
      : undefined;

    if (payload.visualMode === 'hyperframes_motion') {
      let resolvedLogoPath: string | undefined;
      if (payload.logoPath || payload.logoUrl) {
        resolvedLogoPath = await resolveLocalFileForHybridAsset({
          filePath: payload.logoPath,
          fileUrl: payload.logoUrl,
          fallbackPath: path.join(tempDir, 'brand-logo.png'),
        }).catch(() => undefined);
      }

      await renderHyperFramesMotionVideo({
        scenes: hfScenes,
        audioPath,
        outputPath: outPath,
        tempDir,
        aspectRatio,
        resolution: payload.resolution || '720p',
        backdropTheme: payload.backdropTheme,
        templateId: payload.templateId || 'auto',
        templateSeed: `${params.job._id.toString()}:${params.job.topic}`,
        exactTimings,
        subtitleStyle: payload.subtitleStyle || 'pill',
        subtitlePosition: payload.subtitlePosition || 'bottom',
        musicPreset: payload.musicPreset ?? 'ambient_warm',
        topic: params.job.topic,
        logoPath: resolvedLogoPath,
      });
    } else {
      await renderHybridTimelineVideo({
        scenes: clipSpecs,
        aspectRatio,
        resolution: payload.resolution || '720p',
        audioPath,
        outputPath: outPath,
        tempDir,
        scriptText: payload.voiceoverScript || '',
        subtitleStyle: payload.subtitleStyle || 'pill',
        character3d: character3dSpec,
      });
    }

    const stored = await uploadMediaToObjectStorage({
      filePath: outPath,
      key: `${subDir}/${filename}`,
      contentType: 'video/mp4',
    });

    if (isObjectStorageConfigured()) {
      cleanUpLocalPaths.push(outPath);
    }

    const ttsCostEst =
      usedTtsProvider === 'edge-tts' ||
      usedTtsProvider === 'kokoro' ||
      usedTtsProvider === 'recorded'
        ? 0
        : 0.005;

    await recordAiCostTelemetry({
      tenantId: params.job.tenantId,
      userId: params.job.userId,
      workspaceId: params.job.workspaceId,
      postLogId: params.job._id.toString(),
      postType,
      action: `studio_${postType.toLowerCase()}_background_render`,
      topic: params.job.topic,
      creditsCharged: payload.creditsCharged || 0,
      items: [
        ...(totalImgCostUsd > 0
          ? [
              {
                component: 'image' as const,
                provider: 'runware',
                model: usedImgModel,
                units: payload.scenes.filter((s) => s.mediaKind === 'ai_image').length || 1,
                unitLabel: 'images',
                costUsd: totalImgCostUsd,
                isEstimated: false,
              },
            ]
          : []),
        {
          component: 'tts' as const,
          provider: usedTtsProvider || 'edge-tts',
          model: usedTtsVoice,
          units: Math.max(1, Math.round(voiceDuration)),
          unitLabel: 'sec',
          costUsd: ttsCostEst,
          isEstimated: true,
        },
      ],
    }).catch(() => undefined);

    return {
      caption: params.job.generatedContent || params.job.topic,
      mediaPath: stored.filePath,
      mediaUrl: stored.url,
      usedImageModel: usedImgModel,
      usedTtsProvider,
      usedTtsVoice,
      generationCostUsd: totalImgCostUsd + ttsCostEst,
      costIsEstimated: true,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    for (const p of cleanUpLocalPaths) {
      await fs.rm(p, { force: true }).catch(() => undefined);
    }
  }
}
