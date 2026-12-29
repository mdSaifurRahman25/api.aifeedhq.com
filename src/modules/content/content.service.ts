import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../../core/errors.js';
import {
  getObjectStorageConfig,
  isObjectStorageConfigured,
  resolveManagedMediaLocalPath,
  uploadMediaToObjectStorage,
} from '../../core/storage.js';
import {
  getActiveRunwareModels,
  getActiveTextModels,
} from '../admin/platformSettings.service.js';
import { PostType } from '../posts/posts.model.js';
import {
  extractTalkingCharacterPoseBinary,
  ITalkingCharacter,
  TalkingCharacterPose,
  UserProfile,
} from '../profile/profile.model.js';
import {
  resolveTenantWorkspace,
  resolveWorkspaceBrainContent,
} from '../workspaces/workspaces.service.js';
import {
  direct3dSceneBeat,
  type Character3dEmotion,
  type Character3dFraming,
  type Character3dId,
  type Character3dSide,
} from './character3d.service.js';
import {
  alignSegmentsToSpeechAudio,
  checkFfmpegAvailable,
  concatAudioClips,
  extractSpeechPoseLevels,
  generateNeutralStudioBackdropPng,
  getAudioDurationSec,
  HybridSceneClipSpec,
  LongVideoResolution,
  LongVideoSubtitleStyle,
  MotionGraphicRenderScene,
  ReelAudioMixOptions,
  ReelCharacterLayoutPreset,
  ReelColorLook,
  ReelColorTuning,
  ReelEnterDirection,
  ReelHookOverlayOptions,
  ReelMotionBackdropTheme,
  ReelMotionStageMode,
  ReelMusicPreset,
  ReelSubtitleOptions,
  ReelSubtitleSegment,
  ReelVisualMotion,
  ReelWatermarkOptions,
  renderHybridTimelineVideo,
  renderImageWithHeadlineOverlay,
  renderLongVideo,
  renderMotionGraphicsReel,
  renderStoryMedia,
  trimSpeechClipAudio,
} from './ffmpeg.service.js';
import {
  isBuiltInFinanceSceneId,
  matchFinanceSceneForText,
  matchFinanceSceneStrict,
  ReelSceneVisualEffect,
  resolveFinanceSceneAssetPath,
  VALID_SCENE_EFFECTS,
} from './financeLibrary.js';
import { renderHyperFramesCarouselSlides } from './hyperframes.service.js';
import {
  generateImage,
  getAvailableImageProvider,
  ImageAspectRatio,
} from './imageGenerator.service.js';
import {
  GeneratedPostPlan,
  generateLongVideoVisualPrompts,
  generateMotionGraphicsScript,
  generatePostPlan,
  getAvailableTextProvider,
} from './textGenerator.service.js';
import {
  getAvailableTtsProvider,
  splitTextIntoSpeechChunks,
  synthesizeSpeech,
  TtsOverrideConfig,
} from './tts.service.js';

export interface GeneratedContentOutput {
  postType: PostType;
  topic: string;
  caption: string;
  followUpComments?: string[];
  mediaPath: string;
  mediaUrl: string;
  mediaUrls?: string[];
  usedTextModel?: string;
  usedImageModel?: string;
  usedTtsProvider?: string;
  usedTtsVoice?: string;
  generationCostUsd?: number;
  costIsEstimated?: boolean;
  plan: GeneratedPostPlan;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex;
        nextIndex += 1;
        results[current] = await mapper(items[current], current);
      }
    }),
  );

  return results;
}

const DEFAULT_TEXT_PLAN_EST_USD = 0.0002;

const UPLOADS_IMAGES_DIR = path.resolve(process.cwd(), 'uploads', 'images');
const UPLOADS_VIDEOS_DIR = path.resolve(process.cwd(), 'uploads', 'videos');
const UPLOADS_STORIES_DIR = path.resolve(process.cwd(), 'uploads', 'stories');
const UPLOADS_AUDIOS_DIR = path.resolve(process.cwd(), 'uploads', 'audios');

async function generateVisualWithHeadline(params: {
  prompt: string;
  headline?: string;
}): Promise<{
  filePath: string;
  publicUrl: string;
  model?: string;
  costUsd: number;
  costIsEstimated: boolean;
}> {
  const filename = `img-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.png`;
  const finalPath = path.join(UPLOADS_IMAGES_DIR, filename);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-img-'));
  const rawPath = path.join(tempDir, 'raw.png');

  try {
    const gen = await generateImage({
      prompt: params.prompt,
      aspectRatio: '1:1',
      outputFilePath: rawPath,
    });

    await fs.mkdir(path.dirname(finalPath), { recursive: true });
    let overlaid = false;
    if (params.headline?.trim()) {
      try {
        overlaid = await renderImageWithHeadlineOverlay({
          imagePath: rawPath,
          headline: params.headline,
          outputPath: finalPath,
          tempDir,
        });
      } catch (err) {
        console.warn(
          '[image:overlay] Skipping headline overlay due to FFmpeg error:',
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (!overlaid) {
      await fs.copyFile(rawPath, finalPath);
    }

    const stored = await uploadMediaToObjectStorage({
      filePath: finalPath,
      key: `images/${filename}`,
      contentType: 'image/png',
    });

    return {
      filePath: stored.filePath,
      publicUrl: stored.url,
      model: gen.model,
      costUsd: gen.costUsd ?? 0,
      costIsEstimated: gen.costIsEstimated !== false,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function getMediaCapabilities() {
  const [ffmpeg, runwareModels, textModels] = await Promise.all([
    checkFfmpegAvailable(),
    getActiveRunwareModels(),
    getActiveTextModels(),
  ]);
  return {
    textProvider: getAvailableTextProvider(),
    textModels: textModels.map((m) => m.id),
    imageProvider: getAvailableImageProvider(),
    imageModels:
      getAvailableImageProvider() === 'runware'
        ? runwareModels.map((m) => m.id)
        : [],
    ttsProvider: getAvailableTtsProvider(),
    ffmpeg,
    objectStorage: isObjectStorageConfigured() ? 'r2' : 'local',
  };
}

export async function resolveBrainContentForGeneration(params: {
  tenantId: string;
  workspaceId?: string;
  brainText?: string;
}): Promise<string> {
  const overrideText = params.brainText?.trim();
  if (overrideText) {
    return overrideText;
  }

  const config = await resolveTenantWorkspace(params.tenantId, params.workspaceId);
  const brain = await resolveWorkspaceBrainContent(config, {
    tenantId: params.tenantId,
  });
  return brain.content;
}

export interface ImageDraftAssetOutput {
  postType: PostType;
  topic: string;
  caption: string;
  followUpComments?: string[];
  headline: string;
  imagePrompt: string;
  aspectRatio: ImageAspectRatio;
  imageDataUrl: string;
  usedImageProvider?: string;
  usedImageModel?: string;
  imageCostUsd?: number;
  imageCostIsEstimated?: boolean;
  usedTextModel?: string;
}

/**
 * Generates an editable social image draft (base Runware artwork + suggested headline + caption)
 * without baking static overlay text onto the background so users can customize it interactively.
 */
export async function generateImageDraftAsset(params: {
  postType: PostType;
  topic: string;
  brainContent: string;
  instructions?: string;
  visualStyle?: string;
  colorMood?: string;
  headlineMode?: 'clean' | 'ai_text';
  referenceImages?: string[];
  aspectRatio?: ImageAspectRatio;
  regenerateImageOnly?: boolean;
  existingCaption?: string;
  existingHeadline?: string;
  followUpCommentCount?: number | 'auto';
  existingFollowUpComments?: string[];
}): Promise<ImageDraftAssetOutput> {
  const aspectRatio: ImageAspectRatio =
    params.aspectRatio === '1:1' ||
    params.aspectRatio === '4:5' ||
    params.aspectRatio === '2:3' ||
    params.aspectRatio === '9:16' ||
    params.aspectRatio === '16:9'
      ? params.aspectRatio
      : params.postType === 'Story'
        ? '9:16'
        : '1:1';

  const refs = (params.referenceImages || [])
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .slice(0, 3);

  const plan = await generatePostPlan({
    brainContent: params.brainContent,
    postType: params.postType,
    topic: params.topic,
    instructions: params.instructions,
    visualStyle: params.visualStyle,
    colorMood: params.colorMood,
    headlineMode: params.headlineMode,
    referenceImagesCount: refs.length,
    followUpCommentCount: params.postType === 'Image' ? params.followUpCommentCount : undefined,
  });

  const prompt = plan.imagePrompt?.trim() || params.topic;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-img-draft-'));
  const rawPath = path.join(tempDir, 'draft.png');

  try {
    const genImg = await generateImage({
      prompt,
      aspectRatio,
      outputFilePath: rawPath,
      allowText: params.headlineMode === 'ai_text',
      referenceImages: refs.length > 0 ? refs : undefined,
    });
    const buffer = await fs.readFile(rawPath);
    const imageDataUrl = `data:image/png;base64,${buffer.toString('base64')}`;

    const useExistingCaption =
      params.regenerateImageOnly && typeof params.existingCaption === 'string' && params.existingCaption.trim().length > 0;
    const useExistingHeadline =
      params.regenerateImageOnly && typeof params.existingHeadline === 'string' && params.existingHeadline.trim().length > 0;
    const useExistingComments =
      params.regenerateImageOnly &&
      Array.isArray(params.existingFollowUpComments) &&
      params.existingFollowUpComments.some((c) => Boolean(c?.trim()));

    return {
      postType: params.postType,
      topic: params.topic,
      caption: useExistingCaption ? params.existingCaption!.trim() : plan.caption,
      ...(useExistingComments
        ? {
            followUpComments: params.existingFollowUpComments!
              .map((c) => c.trim())
              .filter(Boolean),
          }
        : plan.followUpComments && plan.followUpComments.length > 0
          ? { followUpComments: plan.followUpComments }
          : {}),
      headline: useExistingHeadline
        ? params.existingHeadline!.trim()
        : plan.headline?.trim() || params.topic,
      imagePrompt: prompt,
      aspectRatio,
      imageDataUrl,
      usedImageProvider: genImg.provider,
      usedImageModel: genImg.model || '',
      imageCostUsd: genImg.costUsd ?? 0,
      imageCostIsEstimated: genImg.costIsEstimated !== false,
      usedTextModel: plan.model || '',
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function decodeImageDataUrl(dataUrl: string): {
  ext: string;
  contentType: string;
  buffer: Buffer;
} {
  const match = dataUrl
    .trim()
    .match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) {
    throw new AppError(
      'Invalid image payload. Expected PNG, JPEG, or WebP base64 data URL.',
      400,
      'VALIDATION_ERROR',
    );
  }
  const rawSubtype = match[1].toLowerCase();
  const ext = rawSubtype === 'jpeg' || rawSubtype === 'jpg' ? 'jpg' : rawSubtype;
  const contentType = `image/${rawSubtype === 'jpg' ? 'jpeg' : rawSubtype}`;
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');

  if (buffer.byteLength === 0 || buffer.byteLength > 10 * 1024 * 1024) {
    throw new AppError(
      'Uploaded studio image must be between 1 byte and 10 MB.',
      400,
      'VALIDATION_ERROR',
    );
  }

  return { ext, contentType, buffer };
}

/**
 * Validates and persists a finalized studio-rendered image (`data:image/...;base64,...`)
 * to R2 / local managed storage for scheduling or instant publishing.
 */
export async function saveUploadedStudioMedia(params: {
  dataUrl: string;
  postType?: PostType;
}): Promise<{ mediaUrl: string; mediaPath: string }> {
  const { ext, contentType, buffer } = decodeImageDataUrl(params.dataUrl);

  const isStory = params.postType === 'Story';
  const targetDir = isStory ? UPLOADS_STORIES_DIR : UPLOADS_IMAGES_DIR;
  const subKey = isStory ? 'stories' : 'images';
  const filename = `studio-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
  const filePath = path.join(targetDir, filename);

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, buffer);

  const stored = await uploadMediaToObjectStorage({
    filePath,
    key: `${subKey}/${filename}`,
    contentType,
  });

  return {
    mediaUrl: stored.url,
    mediaPath: stored.filePath,
  };
}

/**
 * Validates and saves user-uploaded Reel background music audio (`data:audio/...;base64,...`)
 * to managed `/uploads/audios` (or object storage).
 */
export async function saveUploadedStudioAudio(params: {
  dataUrl: string;
}): Promise<{ mediaUrl: string; mediaPath: string }> {
  const match = params.dataUrl
    .trim()
    .match(/^data:audio\/(mpeg|mp3|wav|x-wav|mp4|m4a|x-m4a|aac|ogg);base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) {
    throw new AppError(
      'Invalid audio payload. Expected MP3, WAV, M4A, AAC, or OGG base64 data URL.',
      400,
      'VALIDATION_ERROR',
    );
  }
  const rawSubtype = match[1].toLowerCase();
  const ext =
    rawSubtype === 'mpeg' || rawSubtype === 'mp3'
      ? 'mp3'
      : rawSubtype === 'wav' || rawSubtype === 'x-wav'
        ? 'wav'
        : rawSubtype === 'ogg'
          ? 'ogg'
          : 'm4a';
  const contentType = `audio/${rawSubtype === 'mp3' ? 'mpeg' : rawSubtype === 'm4a' || rawSubtype === 'x-m4a' ? 'mp4' : rawSubtype}`;
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');

  if (buffer.byteLength === 0 || buffer.byteLength > 12 * 1024 * 1024) {
    throw new AppError(
      'Uploaded background audio must be between 1 byte and 12 MB.',
      400,
      'VALIDATION_ERROR',
    );
  }

  const filename = `bg-audio-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
  const filePath = path.join(UPLOADS_AUDIOS_DIR, filename);

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, buffer);

  const stored = await uploadMediaToObjectStorage({
    filePath,
    key: `audios/${filename}`,
    contentType,
  });

  return {
    mediaUrl: stored.url,
    mediaPath: stored.filePath,
  };
}

async function resolveManagedOrRemoteAsset(params: {
  localOrStoredPath?: string;
  url?: string;
  imageDataUrl?: string;
  fallbackExt: string;
  prefix: string;
  tempDir: string;
}): Promise<string | null> {
  const localPath = resolveManagedMediaLocalPath(params.localOrStoredPath, params.url);
  if (localPath) {
    try {
      const stat = await fs.stat(localPath);
      if (stat.isFile() && stat.size > 0) {
        return localPath;
      }
    } catch {
      // Fallback to remote URL or inline data URL
    }
  }

  if (params.url?.trim()) {
    const poseMatch = params.url
      .trim()
      .match(/\/api\/(?:v1\/)?profile\/character-pose\/([^/?#]+)\/(closed|half|open)(?:$|[?#])/i);
    if (poseMatch) {
      const poseUserId = decodeURIComponent(poseMatch[1]);
      const poseKey = poseMatch[2].toLowerCase() as TalkingCharacterPose;
      const profileDoc = await UserProfile.findOne({ userId: poseUserId })
        .select('talkingCharacter')
        .lean<{ talkingCharacter?: ITalkingCharacter }>();
      const storedPose = extractTalkingCharacterPoseBinary(profileDoc?.talkingCharacter, poseKey);
      if (storedPose) {
        const ext = storedPose.contentType.includes('jpeg')
          ? 'jpg'
          : storedPose.contentType.includes('webp')
            ? 'webp'
            : 'png';
        const destPath = path.join(params.tempDir, `${params.prefix}.${ext}`);
        await fs.writeFile(destPath, storedPose.buffer);
        return destPath;
      }
    }
  }

  if (params.url?.trim() && isAllowedManagedSlideUrl(params.url.trim())) {
    const res = await fetch(params.url.trim(), { signal: AbortSignal.timeout(20_000) });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > 0) {
        const destPath = path.join(params.tempDir, `${params.prefix}.${params.fallbackExt}`);
        await fs.writeFile(destPath, buf);
        return destPath;
      }
    }
  }

  if (params.imageDataUrl?.trim()) {
    const { ext, buffer } = decodeImageDataUrl(params.imageDataUrl);
    const destPath = path.join(params.tempDir, `${params.prefix}.${ext}`);
    await fs.writeFile(destPath, buffer);
    return destPath;
  }

  return null;
}

function isAllowedManagedSlideUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const objCfg = getObjectStorageConfig();
    if (objCfg?.publicBaseUrl && rawUrl.startsWith(objCfg.publicBaseUrl)) {
      return true;
    }
    if (
      parsed.pathname.includes('/uploads/') ||
      parsed.pathname.includes('/api/v1/profile/character-pose/') ||
      parsed.pathname.includes('/api/profile/character-pose/')
    ) {
      const publicOrigin = (
        process.env.PUBLIC_BASE_URL ||
        process.env.BACKEND_URL ||
        process.env.BETTER_AUTH_URL ||
        ''
      ).trim();
      if (publicOrigin) {
        try {
          if (new URL(publicOrigin).origin === parsed.origin) return true;
        } catch {
          // ignore invalid env URL
        }
      }
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

async function synthesizeReelAudioTimeline(params: {
  cleanScript: string;
  items: Array<{ narration?: string; durationSec?: number }>;
  audioPath: string;
  tempDir: string;
  voiceSpeed: number;
  voiceOverride?: TtsOverrideConfig;
}): Promise<{
  sceneDurationsSec: number[];
  subtitleSegments?: ReelSubtitleSegment[];
  ttsProvider: string;
  ttsVoice: string;
}> {
  const allHaveNarration =
    params.items.length > 0 && params.items.every((s) => Boolean(s.narration?.trim()));
  // Synthesize the full Reel narration in one continuous TTS call so voice tone/pitch stays uniform across scenes
  const spokenScript = allHaveNarration
    ? params.items.map((s) => s.narration!.trim()).join(' ')
    : params.cleanScript;

  const rawFull = path.join(params.tempDir, 'reel-voice-raw.mp3');
  const ttsRes = await synthesizeSpeech(spokenScript, rawFull, params.voiceOverride);
  await trimSpeechClipAudio({
    inputPath: rawFull,
    outputPath: params.audioPath,
    speed: params.voiceSpeed,
    expectedText: spokenScript,
  });

  if (allHaveNarration) {
    const aligned = await alignSegmentsToSpeechAudio({
      audioPath: params.audioPath,
      items: params.items.map((item) => ({
        text: item.narration!.trim(),
        ...(typeof item.durationSec === 'number' && item.durationSec > 0
          ? { weightHintSec: item.durationSec }
          : {}),
      })),
    });
    return {
      sceneDurationsSec: aligned.map((seg) => seg.durationSec),
      subtitleSegments: aligned.map((seg) => ({
        text: seg.text,
        startSec: seg.startSec,
        endSec: seg.endSec,
      })),
      ttsProvider: ttsRes.provider,
      ttsVoice: ttsRes.voice || '',
    };
  }

  const totalDur = await getAudioDurationSec(params.audioPath);
  const weights = params.items.map((s) =>
    s.narration?.trim()
      ? s.narration.trim().split(/\s+/).length
      : typeof s.durationSec === 'number' && s.durationSec > 0
        ? s.durationSec
        : 5,
  );
  const sumWeights = weights.reduce((acc, w) => acc + w, 0) || 1;
  return {
    sceneDurationsSec: weights.map((w) => (totalDur * w) / sumWeights),
    ttsProvider: ttsRes.provider,
    ttsVoice: ttsRes.voice || '',
  };
}

const BUILT_IN_MOTION_CHARACTER_IDS = new Set([
  'guide-explaining',
  'guide-thinking',
  'guide-alert',
  'guide-celebrating',
  'owl-mentor',
  'taka-buddy',
]);

function isBuiltInCharacterId(id?: string): id is string {
  if (!id) return false;
  return (
    BUILT_IN_MOTION_CHARACTER_IDS.has(id) ||
    /^human-(0[1-9]|[1-4][0-9]|50)$/.test(id)
  );
}

const VALID_VISUAL_MOTIONS = new Set<ReelVisualMotion>(['none', 'zoom_in', 'zoom_out']);
const VALID_ENTER_DIRECTIONS = new Set<ReelEnterDirection>([
  'none',
  'left',
  'right',
  'top',
  'bottom',
]);

/**
 * Synthesizes voice timeline + trims trailing noise + returns exact scene durations,
 * subtitle segments, public MP3 URL, and 3-level speech lip-sync energy buckets for live browser preview.
 */
export async function synthesizeReelVoicePreviewAsset(params: {
  voiceoverScript: string;
  voiceOverride?: TtsOverrideConfig;
  voiceSpeed?: number;
  items: Array<{ narration?: string; durationSec?: number }>;
}): Promise<{
  audioUrl: string;
  audioPath: string;
  totalDurationSec: number;
  sceneDurationsSec: number[];
  subtitleSegments: ReelSubtitleSegment[];
  speechLevels: Array<0 | 1 | 2>;
}> {
  const cleanScript = params.voiceoverScript.trim();
  if (!cleanScript) {
    throw new AppError('voiceoverScript is required to preview voice timeline', 400, 'VALIDATION_ERROR');
  }
  if (!Array.isArray(params.items) || params.items.length === 0 || params.items.length > 20) {
    throw new AppError('Provide between 1 and 20 scenes to preview voice', 400, 'VALIDATION_ERROR');
  }

  const jobId = `voice-preview-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `aifeedhq-${jobId}-`));
  const voiceSpeed =
    typeof params.voiceSpeed === 'number' && Number.isFinite(params.voiceSpeed)
      ? Math.min(1.25, Math.max(0.85, params.voiceSpeed))
      : 1;
  const filename = `${jobId}.mp3`;
  const persistedAudioPath = path.join(UPLOADS_AUDIOS_DIR, filename);

  try {
    await fs.mkdir(UPLOADS_AUDIOS_DIR, { recursive: true });
    const timeline = await synthesizeReelAudioTimeline({
      cleanScript,
      items: params.items,
      audioPath: persistedAudioPath,
      tempDir,
      voiceSpeed,
      voiceOverride: params.voiceOverride,
    });
    const [totalDurationSec, speechLevels] = await Promise.all([
      getAudioDurationSec(persistedAudioPath),
      extractSpeechPoseLevels(persistedAudioPath),
    ]);
    const stored = await uploadMediaToObjectStorage({
      filePath: persistedAudioPath,
      key: `audios/${filename}`,
      contentType: 'audio/mpeg',
    });

    let cursor = 0;
    const subtitleSegments: ReelSubtitleSegment[] =
      timeline.subtitleSegments && timeline.subtitleSegments.length > 0
        ? timeline.subtitleSegments
        : timeline.sceneDurationsSec.map((dur, idx) => {
            const startSec = cursor;
            const endSec = cursor + dur;
            cursor = endSec;
            return {
              text: params.items[idx]?.narration?.trim() || '',
              startSec,
              endSec,
            };
          });

    return {
      audioUrl: stored.url,
      audioPath: stored.filePath,
      totalDurationSec,
      sceneDurationsSec: timeline.sceneDurationsSec,
      subtitleSegments,
      speechLevels,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Renders an animated Motion Graphics Reel MP4 (kinetic cards, glowing aurora backdrop, progress bars)
 * synchronized to per-scene TTS audio with zero Runware image costs.
 */
export async function renderMotionGraphicsReelAsset(params: {
  voiceoverScript: string;
  voiceOverride?: TtsOverrideConfig;
  voiceSpeed?: number;
  fixedCardDurationSec?: number;
  stageMode?: ReelMotionStageMode;
  layoutPreset?: ReelCharacterLayoutPreset;
  backdropTheme?: ReelMotionBackdropTheme;
  subtitleOptions?: Omit<ReelSubtitleOptions, 'segments'>;
  hookOverlay?: ReelHookOverlayOptions;
  colorLook?: ReelColorLook;
  colorTuning?: ReelColorTuning;
  watermark?: {
    imagePath?: string;
    imageUrl?: string;
    imageDataUrl?: string;
    position?: ReelWatermarkOptions['position'];
    opacity?: number;
    size?: ReelWatermarkOptions['size'];
  };
  audioMix?: {
    voiceVolume?: number;
    musicVolume?: number;
    musicPreset?: ReelMusicPreset;
    musicPath?: string;
    musicUrl?: string;
  };
  scenes: MotionGraphicRenderScene[];
}): Promise<{ mediaUrl: string; mediaPath: string; ttsProvider?: string; ttsVoice?: string }> {
  const cleanScript = params.voiceoverScript.trim();
  if (!cleanScript) {
    throw new AppError('voiceoverScript is required to render Motion Graphics Reel', 400, 'VALIDATION_ERROR');
  }
  if (!Array.isArray(params.scenes) || params.scenes.length === 0 || params.scenes.length > 20) {
    throw new AppError('Provide between 1 and 20 motion scenes to render', 400, 'VALIDATION_ERROR');
  }

  const fixedCardDurationSec =
    typeof params.fixedCardDurationSec === 'number' && Number.isFinite(params.fixedCardDurationSec)
      ? params.fixedCardDurationSec
      : 0;

  const jobId = `studio-motion-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `aifeedhq-${jobId}-`));
  const audioPath = path.join(tempDir, 'motion-voice.mp3');
  const voiceSpeed =
    typeof params.voiceSpeed === 'number' && Number.isFinite(params.voiceSpeed)
      ? Math.min(1.25, Math.max(0.85, params.voiceSpeed))
      : 1;

  try {
    const [audioTimeline, watermarkPath, customMusicPath, resolvedSceneAssets] = await Promise.all([
      synthesizeReelAudioTimeline({
        cleanScript,
        items: params.scenes,
        audioPath,
        tempDir,
        voiceSpeed,
        voiceOverride: params.voiceOverride,
      }),
      params.watermark
        ? resolveManagedOrRemoteAsset({
            localOrStoredPath: params.watermark.imagePath,
            url: params.watermark.imageUrl,
            imageDataUrl: params.watermark.imageDataUrl,
            fallbackExt: 'png',
            prefix: 'watermark-logo',
            tempDir,
          })
        : Promise.resolve(null),
      params.audioMix?.musicPath || params.audioMix?.musicUrl
        ? resolveManagedOrRemoteAsset({
            localOrStoredPath: params.audioMix.musicPath,
            url: params.audioMix.musicUrl,
            fallbackExt: 'mp3',
            prefix: 'bg-music',
            tempDir,
          })
        : Promise.resolve(null),
      Promise.all(
        params.scenes.map(async (sc, idx) => {
          const customVisualTask =
            !isBuiltInFinanceSceneId(sc.sceneVisualId) &&
            (sc.sceneVisualPath || sc.sceneVisualUrl || sc.sceneVisualDataUrl)
              ? resolveManagedOrRemoteAsset({
                  localOrStoredPath: sc.sceneVisualPath,
                  url: sc.sceneVisualUrl,
                  imageDataUrl: sc.sceneVisualDataUrl,
                  fallbackExt: 'png',
                  prefix: `motion-custom-vis-${idx}`,
                  tempDir,
                })
              : Promise.resolve(null);

          let charAssets: {
            imagePath?: string;
            halfImagePath?: string;
            talkImagePath?: string;
          } = {};

          if (sc.imagePath || sc.imageUrl || sc.imageDataUrl) {
            const [resolvedClosed, resolvedHalf, resolvedOpen] = await Promise.all([
              resolveManagedOrRemoteAsset({
                localOrStoredPath: sc.imagePath,
                url: sc.imageUrl,
                imageDataUrl: sc.imageDataUrl,
                fallbackExt: 'png',
                prefix: `motion-img-${idx}-closed`,
                tempDir,
              }),
              sc.halfImagePath || sc.halfImageUrl || sc.halfImageDataUrl
                ? resolveManagedOrRemoteAsset({
                    localOrStoredPath: sc.halfImagePath,
                    url: sc.halfImageUrl,
                    imageDataUrl: sc.halfImageDataUrl,
                    fallbackExt: 'png',
                    prefix: `motion-img-${idx}-half`,
                    tempDir,
                  })
                : Promise.resolve(null),
              sc.talkImagePath || sc.talkImageUrl
                ? resolveManagedOrRemoteAsset({
                    localOrStoredPath: sc.talkImagePath,
                    url: sc.talkImageUrl,
                    fallbackExt: 'png',
                    prefix: `motion-img-${idx}-open`,
                    tempDir,
                  })
                : Promise.resolve(null),
            ]);
            charAssets = {
              imagePath: resolvedClosed || undefined,
              halfImagePath: resolvedHalf || undefined,
              talkImagePath: resolvedOpen || undefined,
            };
          } else if (isBuiltInCharacterId(sc.presetCharacterId)) {
            const charDir = path.resolve(process.cwd(), 'assets', 'characters');
            const charPath = path.join(charDir, `${sc.presetCharacterId}.png`);
            const talkPath = path.join(charDir, `${sc.presetCharacterId}-talk.png`);
            let resolvedBase: string | undefined;
            let resolvedTalk: string | undefined;
            try {
              await fs.access(charPath);
              resolvedBase = charPath;
            } catch {
              resolvedBase = undefined;
            }
            try {
              await fs.access(talkPath);
              resolvedTalk = talkPath;
            } catch {
              resolvedTalk = undefined;
            }
            charAssets = {
              imagePath: resolvedBase,
              halfImagePath: undefined,
              talkImagePath: resolvedTalk,
            };
          }

          const customVisualPath = await customVisualTask;
          return {
            ...charAssets,
            customVisualPath: customVisualPath || undefined,
          };
        }),
      ),
    ]);

    const resolvedScenes = params.scenes.map((sc, idx) => {
      const sceneVisualPath = isBuiltInFinanceSceneId(sc.sceneVisualId)
        ? resolveFinanceSceneAssetPath(sc.sceneVisualId)
        : resolvedSceneAssets[idx]?.customVisualPath;
      const visualEffect: ReelSceneVisualEffect | undefined =
        sc.visualEffect && VALID_SCENE_EFFECTS.has(sc.visualEffect)
          ? sc.visualEffect
          : undefined;
      const visualMotion: ReelVisualMotion | undefined =
        sc.visualMotion && VALID_VISUAL_MOTIONS.has(sc.visualMotion)
          ? sc.visualMotion
          : undefined;
      const visualEnterFrom: ReelEnterDirection | undefined =
        sc.visualEnterFrom && VALID_ENTER_DIRECTIONS.has(sc.visualEnterFrom)
          ? sc.visualEnterFrom
          : undefined;
      const charEnterFrom: ReelEnterDirection | undefined =
        sc.charEnterFrom && VALID_ENTER_DIRECTIONS.has(sc.charEnterFrom)
          ? sc.charEnterFrom
          : undefined;
      return {
        ...sc,
        imagePath: resolvedSceneAssets[idx]?.imagePath,
        halfImagePath: resolvedSceneAssets[idx]?.halfImagePath,
        talkImagePath: resolvedSceneAssets[idx]?.talkImagePath,
        sceneVisualPath,
        visualEffect,
        visualMotion,
        visualEnterFrom,
        charEnterFrom,
        imageLayout:
          sc.imageLayout ||
          (sc.presetCharacterId && !sc.imagePath && !sc.imageUrl && !sc.imageDataUrl
            ? 'mascot'
            : undefined),
      };
    });

    const filename = `${jobId}.mp4`;
    const outputPath = path.join(UPLOADS_VIDEOS_DIR, filename);
    await renderMotionGraphicsReel({
      scenes: resolvedScenes,
      audioPath,
      sceneDurationsSec: audioTimeline.sceneDurationsSec,
      fixedCardDurationSec,
      stageMode: params.stageMode || 'character',
      layoutPreset: params.layoutPreset || 'corner_middle',
      outputPath,
      tempDir,
      backdropTheme: params.backdropTheme || 'indigo_aurora',
      subtitleOptions: {
        ...params.subtitleOptions,
        segments: audioTimeline.subtitleSegments,
      },
      hookOverlay: params.hookOverlay,
      colorLook: params.colorLook,
      colorTuning: params.colorTuning,
      watermark: watermarkPath
        ? {
            imagePath: watermarkPath,
            position: params.watermark?.position,
            opacity: params.watermark?.opacity,
            size: params.watermark?.size,
          }
        : undefined,
      audioMix: {
        voiceVolume: params.audioMix?.voiceVolume,
        musicVolume: params.audioMix?.musicVolume,
        musicPreset: params.audioMix?.musicPreset,
        musicPath: customMusicPath || undefined,
      },
      fastPreset: true,
    });

    const stored = await uploadMediaToObjectStorage({
      filePath: outputPath,
      key: `videos/${filename}`,
      contentType: 'video/mp4',
    });

    return {
      mediaUrl: stored.url,
      mediaPath: stored.filePath,
      ttsProvider: audioTimeline.ttsProvider,
      ttsVoice: audioTimeline.ttsVoice,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Generates post caption and rendered media asset (if applicable) for a given `Post_Type`.
 */
export async function generateContentForPost(params: {
  postType: PostType;
  topic: string;
  brainContent: string;
  voiceOverride?: TtsOverrideConfig;
  reelVisualStyle?: '2d_animation' | '3d_presenter';
  longVideoOptions?: {
    imagesPerMinute?: 6 | 8 | 10;
    subtitleStyle?: LongVideoSubtitleStyle;
    resolution?: LongVideoResolution;
  };
  followUpCommentCount?: number | 'auto';
}): Promise<GeneratedContentOutput> {
  if (params.postType === 'Reel') {
    const motionDraft = await generateMotionGraphicsScript({
      brainContent: params.brainContent,
      topic: params.topic,
    });
    if (params.reelVisualStyle === '3d_presenter') {
      const reelJobId = `auto-3d-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `aifeedhq-${reelJobId}-`));
      const audioPath = path.join(tempDir, 'auto-3d-voice.mp3');
      const outDir = path.resolve(process.cwd(), 'uploads', 'reels');
      const filename = `reel-auto3d-${reelJobId}.mp4`;
      const outputPath = path.join(outDir, filename);

      try {
        const ttsRes = await synthesizeSpeech(
          motionDraft.voiceoverScript,
          audioPath,
          params.voiceOverride,
        );
        const usedIds = new Set<string>();
        const scenesList = motionDraft.motionScenes;
        const clipSpecs: HybridSceneClipSpec[] = [];
        const sceneStates: Array<{
          characterId: Character3dId;
          emotion: Character3dEmotion;
          framing: Character3dFraming;
          side: Character3dSide;
          headline: string;
          subtext: string;
          narration: string;
        }> = [];

        for (let idx = 0; idx < scenesList.length; idx += 1) {
          const sc = scenesList[idx];
          const strictMatch = matchFinanceSceneStrict(
            `${params.topic} ${sc.narration || ''} ${sc.headline || ''}`,
            idx,
            usedIds,
          );
          const candidateVisId =
            sc.sceneVisualId && isBuiltInFinanceSceneId(sc.sceneVisualId)
              ? sc.sceneVisualId
              : strictMatch.sceneVisualId;
          const financeAsset = strictMatch.matched
            ? resolveFinanceSceneAssetPath(candidateVisId)
            : undefined;

          if (financeAsset) {
            clipSpecs.push({
              kind: 'image',
              filePath: financeAsset,
              durationSec: Math.max(3, Number(sc.durationSec) || 5),
              containCard: true,
            });
          } else {
            const neutralPath = path.join(tempDir, `studio-backdrop-${idx}.png`);
            await generateNeutralStudioBackdropPng(neutralPath, idx);
            clipSpecs.push({
              kind: 'image',
              filePath: neutralPath,
              durationSec: Math.max(3, Number(sc.durationSec) || 5),
            });
          }
          const dir = direct3dSceneBeat(
            `${sc.narration || ''} ${sc.headline || ''}`,
            idx,
            scenesList.length,
          );
          sceneStates.push({
            characterId: dir.characterId,
            emotion: dir.emotion,
            framing: dir.framing,
            side: dir.side,
            headline: sc.headline,
            subtext: sc.subtext || sc.metricValue || '',
            narration: sc.narration,
          });
        }

        if (clipSpecs.length > 0) {
          await renderHybridTimelineVideo({
            scenes: clipSpecs,
            aspectRatio: '9:16',
            audioPath,
            outputPath,
            tempDir,
            scriptText: motionDraft.voiceoverScript,
            subtitleStyle: 'pill',
            character3d: {
              characterId: 'mentor-3d',
              sceneStates,
            },
          });
          const stored = await uploadMediaToObjectStorage({
            filePath: outputPath,
            key: `reels/${filename}`,
            contentType: 'video/mp4',
          });
          const reelPlan: GeneratedPostPlan = {
            caption: motionDraft.caption,
            voiceoverScript: motionDraft.voiceoverScript,
            headline: params.topic,
            provider: getAvailableTextProvider() || 'openrouter',
          };
          return {
            postType: params.postType,
            topic: params.topic,
            caption: motionDraft.caption,
            mediaPath: stored.filePath,
            mediaUrl: stored.url,
            usedTextModel: '',
            usedImageModel: '',
            usedTtsProvider: ttsRes.provider,
            usedTtsVoice: ttsRes.voice || '',
            generationCostUsd: DEFAULT_TEXT_PLAN_EST_USD,
            costIsEstimated: true,
            plan: reelPlan,
          };
        }
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    const rendered = await renderMotionGraphicsReelAsset({
      voiceoverScript: motionDraft.voiceoverScript,
      voiceOverride: params.voiceOverride,
      stageMode: 'character',
      layoutPreset: 'corner_middle',
      backdropTheme: 'indigo_aurora',
      scenes: motionDraft.motionScenes.map((sc, idx) => ({
        ...sc,
        presetCharacterId: `human-${String((idx % 50) + 1).padStart(2, '0')}`,
        imageLayout: 'mascot',
      })),
    });
    const reelPlan: GeneratedPostPlan = {
      caption: motionDraft.caption,
      voiceoverScript: motionDraft.voiceoverScript,
      headline: params.topic,
      provider: getAvailableTextProvider() || 'openrouter',
    };
    return {
      postType: params.postType,
      topic: params.topic,
      caption: motionDraft.caption,
      mediaPath: rendered.mediaPath,
      mediaUrl: rendered.mediaUrl,
      usedTextModel: '',
      usedImageModel: '',
      usedTtsProvider: rendered.ttsProvider,
      usedTtsVoice: rendered.ttsVoice,
      generationCostUsd: DEFAULT_TEXT_PLAN_EST_USD,
      costIsEstimated: true,
      plan: reelPlan,
    };
  }

  const plan = await generatePostPlan({
    brainContent: params.brainContent,
    postType: params.postType,
    topic: params.topic,
    followUpCommentCount: params.followUpCommentCount,
  });

  if (params.postType === 'Text') {
    return {
      postType: params.postType,
      topic: params.topic,
      caption: plan.caption,
      ...(plan.followUpComments?.length ? { followUpComments: plan.followUpComments } : {}),
      mediaPath: '',
      mediaUrl: '',
      usedTextModel: plan.model || '',
      usedImageModel: '',
      generationCostUsd: DEFAULT_TEXT_PLAN_EST_USD,
      costIsEstimated: true,
      plan,
    };
  }

  if (params.postType === 'Image') {
    const prompt = plan.imagePrompt || params.topic;
    const img = await generateVisualWithHeadline({
      prompt,
      headline: plan.headline || params.topic,
    });
    return {
      postType: params.postType,
      topic: params.topic,
      caption: plan.caption,
      ...(plan.followUpComments?.length ? { followUpComments: plan.followUpComments } : {}),
      mediaPath: img.filePath,
      mediaUrl: img.publicUrl,
      usedTextModel: plan.model || '',
      usedImageModel: img.model || '',
      generationCostUsd: img.costUsd + DEFAULT_TEXT_PLAN_EST_USD,
      costIsEstimated: img.costIsEstimated,
      plan,
    };
  }

  if (params.postType === 'Carousel') {
    const rawScenes =
      plan.scenes && plan.scenes.length >= 2
        ? plan.scenes.slice(0, 6)
        : [
            { narration: plan.headline || params.topic, visualPrompt: '' },
            { narration: `${params.topic} — মূল পয়েন্ট`, visualPrompt: '' },
            { narration: 'সঠিক পরিকল্পনা ও পরবর্তী ধাপ', visualPrompt: '' },
          ];

    const usedGraphicIds = new Set<string>();
    const smartSlides = rawScenes.map((sc, idx) => {
      const heading = (sc.narration || `Point ${idx + 1}`).trim();
      const matched = matchFinanceSceneForText(
        `${params.topic} ${heading} ${sc.visualPrompt || ''}`,
        idx,
        usedGraphicIds,
      );
      return {
        index: idx,
        headline: heading.length > 70 ? heading.slice(0, 66).replace(/\s+\S*$/, '') : heading,
        bodyText: heading.length > 70 ? heading : '',
        graphicPath: resolveFinanceSceneAssetPath(matched.sceneVisualId),
      };
    });

    const carTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-auto-car-'));
    try {
      const rendered = await renderHyperFramesCarouselSlides({
        topic: params.topic,
        aspectRatio: '4:5',
        slides: smartSlides,
        outputDir: carTempDir,
        templateId: 'auto',
        templateSeed: `${params.topic}:${Date.now()}`,
      });

      await fs.mkdir(UPLOADS_IMAGES_DIR, { recursive: true });
      const storedSlides: Array<{ filePath: string; publicUrl: string }> = [];
      for (let i = 0; i < rendered.slidePaths.length; i += 1) {
        const filename = `carousel-${Date.now()}-${i}-${crypto.randomUUID().slice(0, 6)}.png`;
        const finalPath = path.join(UPLOADS_IMAGES_DIR, filename);
        await fs.copyFile(rendered.slidePaths[i], finalPath);
        const stored = await uploadMediaToObjectStorage({
          filePath: finalPath,
          key: `images/${filename}`,
          contentType: 'image/png',
        });
        storedSlides.push({ filePath: stored.filePath, publicUrl: stored.url });
      }

      const mediaUrls = storedSlides.map((s) => s.publicUrl);
      const firstPath = storedSlides[0]?.filePath || '';
      return {
        postType: params.postType,
        topic: params.topic,
        caption: plan.caption,
        mediaPath: firstPath,
        mediaUrl: mediaUrls[0] || '',
        mediaUrls,
        usedTextModel: plan.model || '',
        usedImageModel: `hyperframes:${rendered.template}`,
        generationCostUsd: DEFAULT_TEXT_PLAN_EST_USD,
        costIsEstimated: true,
        plan,
      };
    } finally {
      await fs.rm(carTempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const jobId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `aifeedhq-${jobId}-`));

  function splitScriptIntoVisualBeats(scriptText: string, count: number): string[] {
    const clean = scriptText.replace(/\s+/g, ' ').trim();
    if (count <= 1 || !clean) return [clean || params.topic];
    const words = clean.split(/\s+/);
    if (words.length <= count) {
      return Array.from({ length: count }, (_, idx) => words[idx % words.length] || params.topic);
    }
    const beats: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const start = Math.floor((i * words.length) / count);
      const end = Math.floor(((i + 1) * words.length) / count);
      const slice = words.slice(start, Math.max(start + 1, end)).join(' ').trim();
      beats.push(slice || params.topic);
    }
    return beats;
  }

  async function generateLongVideoAssets() {
    const allScenes =
      plan.scenes && plan.scenes.length > 0
        ? plan.scenes
        : [
            {
              visualPrompt: params.topic,
              narration: plan.caption,
              durationSec: 20,
            },
          ];

    const voiceoverCandidate = plan.voiceoverScript?.trim() || '';
    const scenesNarration = allScenes
      .map((s) => s.narration)
      .filter(Boolean)
      .join(' ')
      .trim();
    const narration =
      scenesNarration.length > voiceoverCandidate.length * 1.15
        ? scenesNarration
        : voiceoverCandidate || scenesNarration || plan.caption;

    // 1) Synthesize large continuous voice chunks (3800 chars <= ZeoTool's 5000 limit -> 1-2 calls) for consistent prosody
    const speechChunks = splitTextIntoSpeechChunks(narration, 3800);
    const chunkResults = await mapWithConcurrency(speechChunks, 2, async (segText, i) => {
      const rawClip = path.join(tempDir, `long-raw-${i}.mp3`);
      const trimmedClip = path.join(tempDir, `long-trimmed-${i}.mp3`);
      const ttsRes = await synthesizeSpeech(segText, rawClip, params.voiceOverride);
      await trimSpeechClipAudio({
        inputPath: rawClip,
        outputPath: trimmedClip,
        expectedText: segText,
      });
      return {
        trimmedClip,
        provider: ttsRes.provider,
        voice: ttsRes.voice || '',
      };
    });

    const trimmedPaths = chunkResults.map((c) => c.trimmedClip);
    const usedTtsProvider = chunkResults[0]?.provider || '';
    const usedTtsVoice = chunkResults[0]?.voice || '';

    const audioPath = path.join(tempDir, 'long-voice.mp3');
    await concatAudioClips({ audioPaths: trimmedPaths, outputPath: audioPath });
    const totalAudioDur = await getAudioDurationSec(audioPath);

    // Build readable subtitle blocks and snap timestamps to real speech pauses via FFmpeg silencedetect
    const subtitleTexts = splitTextIntoSpeechChunks(narration, 280);
    const alignedSubtitles = await alignSegmentsToSpeechAudio({
      audioPath,
      items: subtitleTexts.map((text) => ({ text })),
    });
    const subtitleSegments: ReelSubtitleSegment[] = alignedSubtitles.map((seg) => ({
      text: seg.text,
      startSec: seg.startSec,
      endSec: seg.endSec,
    }));

    // 2) Calculate exact image count from user's profile Images-Per-Minute setting (6, 8, or 10/min)
    const pace = params.longVideoOptions?.imagesPerMinute;
    const imagesPerMinute = pace === 8 || pace === 10 ? pace : 6;
    const targetImageCount = Math.min(
      48,
      Math.max(4, Math.round((totalAudioDur / 60) * imagesPerMinute)),
    );
    const visualBeats = splitScriptIntoVisualBeats(narration, targetImageCount);
    const existingVisuals = allScenes
      .map((s) => (typeof s.visualPrompt === 'string' ? s.visualPrompt.trim() : ''))
      .filter(Boolean);
    const visualPrompts = await generateLongVideoVisualPrompts({
      brainContent: params.brainContent,
      topic: params.topic,
      beats: visualBeats,
      existingPrompts: existingVisuals,
    });

    const secPerScene = totalAudioDur / Math.max(1, visualPrompts.length);
    const frameResults = await mapWithConcurrency(visualPrompts, 5, async (prompt, i) => {
      const framePath = path.join(tempDir, `long-scene-${i}.png`);
      const genImg = await generateImage({
        prompt: prompt || params.topic,
        aspectRatio: '16:9',
        outputFilePath: framePath,
      });
      return {
        imagePath: framePath,
        durationSec: secPerScene,
        model: genImg.model || '',
        costUsd: genImg.costUsd ?? 0,
        costIsEstimated: genImg.costIsEstimated !== false,
      };
    });

    return {
      renderedScenes: frameResults.map((r) => ({
        imagePath: r.imagePath,
        durationSec: r.durationSec,
      })),
      audioPath,
      narration,
      subtitleSegments,
      usedImgModel: frameResults.find((r) => Boolean(r.model))?.model || '',
      usedTtsProvider,
      usedTtsVoice,
      totalImgCost: frameResults.reduce((sum, r) => sum + r.costUsd, 0),
      anyEstimated: frameResults.some((r) => r.costIsEstimated),
    };
  }

  try {
    if (params.postType === 'Story') {
      const prompt = plan.imagePrompt || params.topic;
      const rawImgPath = path.join(tempDir, 'story-raw.png');
      const voiceText = plan.voiceoverScript?.trim();

      if (voiceText) {
        const audioPath = path.join(tempDir, 'story-voice.mp3');
        const [genImg, ttsResult] = await Promise.all([
          generateImage({
            prompt,
            aspectRatio: '9:16',
            outputFilePath: rawImgPath,
          }),
          synthesizeSpeech(voiceText, audioPath, params.voiceOverride),
        ]);
        const filename = `story-${jobId}.mp4`;
        const outputPath = path.join(UPLOADS_STORIES_DIR, filename);
        await renderStoryMedia({ imagePath: rawImgPath, audioPath, outputPath });
        const stored = await uploadMediaToObjectStorage({
          filePath: outputPath,
          key: `stories/${filename}`,
          contentType: 'video/mp4',
        });
        return {
          postType: params.postType,
          topic: params.topic,
          caption: plan.caption,
          mediaPath: stored.filePath,
          mediaUrl: stored.url,
          usedTextModel: plan.model || '',
          usedImageModel: genImg.model || '',
          usedTtsProvider: ttsResult.provider,
          usedTtsVoice: ttsResult.voice || '',
          generationCostUsd: (genImg.costUsd ?? 0) + DEFAULT_TEXT_PLAN_EST_USD,
          costIsEstimated: genImg.costIsEstimated !== false,
          plan,
        };
      }

      const genImg = await generateImage({
        prompt,
        aspectRatio: '9:16',
        outputFilePath: rawImgPath,
      });
      const filename = `story-${jobId}.jpg`;
      const outputPath = path.join(UPLOADS_STORIES_DIR, filename);
      await renderStoryMedia({ imagePath: rawImgPath, outputPath });
      const stored = await uploadMediaToObjectStorage({
        filePath: outputPath,
        key: `stories/${filename}`,
        contentType: 'image/jpeg',
      });
      return {
        postType: params.postType,
        topic: params.topic,
        caption: plan.caption,
        mediaPath: stored.filePath,
        mediaUrl: stored.url,
        usedTextModel: plan.model || '',
        usedImageModel: genImg.model || '',
        generationCostUsd: (genImg.costUsd ?? 0) + DEFAULT_TEXT_PLAN_EST_USD,
        costIsEstimated: genImg.costIsEstimated !== false,
        plan,
      };
    }

    // Long_Video (16:9)
    const assets = await generateLongVideoAssets();

    const filename = `video-${jobId}.mp4`;
    const outputPath = path.join(UPLOADS_VIDEOS_DIR, filename);
    await renderLongVideo({
      scenes: assets.renderedScenes,
      audioPath: assets.audioPath,
      outputPath,
      tempDir,
      scriptText: assets.narration,
      subtitleStyle: params.longVideoOptions?.subtitleStyle || 'pill',
      resolution: params.longVideoOptions?.resolution || '720p',
      subtitleSegments: assets.subtitleSegments,
    });

    const stored = await uploadMediaToObjectStorage({
      filePath: outputPath,
      key: `videos/${filename}`,
      contentType: 'video/mp4',
    });

    return {
      postType: params.postType,
      topic: params.topic,
      caption: plan.caption,
      mediaPath: stored.filePath,
      mediaUrl: stored.url,
      usedTextModel: plan.model || '',
      usedImageModel: assets.usedImgModel,
      usedTtsProvider: assets.usedTtsProvider,
      usedTtsVoice: assets.usedTtsVoice,
      generationCostUsd: assets.totalImgCost + DEFAULT_TEXT_PLAN_EST_USD,
      costIsEstimated: assets.anyEstimated,
      plan,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
