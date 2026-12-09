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
  checkFfmpegAvailable,
  concatAudioClips,
  getAudioDurationSec,
  MotionGraphicRenderScene,
  ReelAudioMixOptions,
  ReelCharacterLayoutPreset,
  ReelColorLook,
  ReelFitMode,
  ReelHookOverlayOptions,
  ReelMotionBackdropTheme,
  ReelMotionEffect,
  ReelMotionStageMode,
  ReelMusicPreset,
  ReelSlideRenderSpec,
  ReelSubtitleOptions,
  ReelSubtitleSegment,
  ReelTransitionType,
  ReelWatermarkOptions,
  renderImageWithHeadlineOverlay,
  renderLongVideo,
  renderMotionGraphicsReel,
  renderReelVideo,
  renderStoryMedia,
  trimSpeechClipAudio,
} from './ffmpeg.service.js';
import {
  isBuiltInFinanceSceneId,
  ReelSceneVisualEffect,
  resolveFinanceSceneAssetPath,
  VALID_SCENE_EFFECTS,
} from './financeLibrary.js';
import {
  generateImage,
  getAvailableImageProvider,
  ImageAspectRatio,
} from './imageGenerator.service.js';
import {
  GeneratedPostPlan,
  generatePostPlan,
  getAvailableTextProvider,
} from './textGenerator.service.js';
import {
  getAvailableTtsProvider,
  synthesizeSpeech,
  TtsOverrideConfig,
} from './tts.service.js';

export interface GeneratedContentOutput {
  postType: PostType;
  topic: string;
  caption: string;
  mediaPath: string;
  mediaUrl: string;
  mediaUrls?: string[];
  usedTextModel?: string;
  usedImageModel?: string;
  generationCostUsd?: number;
  costIsEstimated?: boolean;
  plan: GeneratedPostPlan;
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
  headline: string;
  imagePrompt: string;
  aspectRatio: ImageAspectRatio;
  imageDataUrl: string;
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
}): Promise<ImageDraftAssetOutput> {
  const aspectRatio: ImageAspectRatio =
    params.aspectRatio === '1:1' || params.aspectRatio === '9:16' || params.aspectRatio === '16:9'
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
  });

  const prompt = plan.imagePrompt?.trim() || params.topic;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-img-draft-'));
  const rawPath = path.join(tempDir, 'draft.png');

  try {
    await generateImage({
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

    return {
      postType: params.postType,
      topic: params.topic,
      caption: useExistingCaption ? params.existingCaption!.trim() : plan.caption,
      headline: useExistingHeadline
        ? params.existingHeadline!.trim()
        : plan.headline?.trim() || params.topic,
      imagePrompt: prompt,
      aspectRatio,
      imageDataUrl,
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

/**
 * Generates a lightweight 9:16 Runware slide JPEG stored on managed storage (/uploads or R2)
 * so Step 3 previews load quickly and Step 4 rendering needs zero base64 re-upload.
 */
export async function generateReelSlideImageAsset(params: {
  visualPrompt: string;
  aspectRatio?: ImageAspectRatio;
}): Promise<{ imageUrl: string; imagePath: string; imageDataUrl?: string }> {
  const prompt = params.visualPrompt.trim();
  if (!prompt) {
    throw new AppError('visualPrompt is required to generate a slide image', 400, 'VALIDATION_ERROR');
  }
  const img = await generateImage({
    prompt,
    aspectRatio: params.aspectRatio || '9:16',
    outputFormat: 'JPG',
  });

  let imageDataUrl: string | undefined;
  const localPath = resolveManagedMediaLocalPath(img.filePath, img.publicUrl);
  if (localPath) {
    try {
      const buf = await fs.readFile(localPath);
      if (buf.byteLength > 0 && buf.byteLength <= 1_500_000) {
        imageDataUrl = `data:image/jpeg;base64,${buf.toString('base64')}`;
      }
    } catch {
      // Non-fatal: `imageUrl` still serves the generated image
    }
  }

  return {
    imageUrl: img.publicUrl,
    imagePath: img.filePath,
    ...(imageDataUrl ? { imageDataUrl } : {}),
  };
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
}> {
  const allHaveNarration = params.items.every((s) => Boolean(s.narration?.trim()));
  if (allHaveNarration) {
    const slideClips = await Promise.all(
      params.items.map(async (item, idx) => {
        const rawClip = path.join(params.tempDir, `slide-raw-${idx}.mp3`);
        const pacedClip = path.join(params.tempDir, `slide-paced-${idx}.mp3`);
        const narration = item.narration!.trim();
        await synthesizeSpeech(narration, rawClip, params.voiceOverride);
        const finalClip = await trimSpeechClipAudio({
          inputPath: rawClip,
          outputPath: pacedClip,
          speed: params.voiceSpeed,
          expectedText: narration,
        });
        const dur = await getAudioDurationSec(finalClip);
        return { finalClip, dur, narration };
      }),
    );

    await concatAudioClips({
      audioPaths: slideClips.map((c) => c.finalClip),
      outputPath: params.audioPath,
    });

    let cursor = 0;
    const subtitleSegments: ReelSubtitleSegment[] = slideClips.map((clip) => {
      const startSec = cursor;
      const endSec = cursor + clip.dur;
      cursor = endSec;
      return { text: clip.narration, startSec, endSec };
    });

    return {
      sceneDurationsSec: slideClips.map((c) => c.dur),
      subtitleSegments,
    };
  }

  const rawFull = path.join(params.tempDir, 'reel-voice-raw.mp3');
  await synthesizeSpeech(params.cleanScript, rawFull, params.voiceOverride);
  await trimSpeechClipAudio({
    inputPath: rawFull,
    outputPath: params.audioPath,
    speed: params.voiceSpeed,
    expectedText: params.cleanScript,
  });
  const totalDur = await getAudioDurationSec(params.audioPath);
  const weights = params.items.map((s) =>
    s.narration?.trim()
      ? s.narration.trim().split(/\s+/).length
      : typeof s.durationSec === 'number' && s.durationSec > 0
        ? s.durationSec
        : 5,
  );
  const sumWeights = weights.reduce((acc, w) => acc + w, 0) || 1;
  return { sceneDurationsSec: weights.map((w) => (totalDur * w) / sumWeights) };
}

/**
 * Synthesizes per-slide voiceover MP3s in parallel (with optional playback tempo adjustment)
 * so every slide visual & subtitle phrase locks tightly to real spoken audio boundaries.
 */
export async function renderReelPreviewAsset(params: {
  voiceoverScript: string;
  voiceOverride?: TtsOverrideConfig;
  voiceSpeed?: number;
  transition?: ReelTransitionType;
  defaultMotion?: ReelMotionEffect;
  subtitleOptions?: Omit<ReelSubtitleOptions, 'segments'>;
  hookOverlay?: ReelHookOverlayOptions;
  colorLook?: ReelColorLook;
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
  slides: Array<{
    imagePath?: string;
    imageUrl?: string;
    imageDataUrl?: string;
    narration?: string;
    durationSec?: number;
    motion?: ReelMotionEffect;
    fitMode?: ReelFitMode;
  }>;
}): Promise<{ mediaUrl: string; mediaPath: string }> {
  const cleanScript = params.voiceoverScript.trim();
  if (!cleanScript) {
    throw new AppError('voiceoverScript is required to render Reel video', 400, 'VALIDATION_ERROR');
  }
  if (!Array.isArray(params.slides) || params.slides.length === 0 || params.slides.length > 8) {
    throw new AppError('Provide between 1 and 8 slides to render Reel video', 400, 'VALIDATION_ERROR');
  }

  const jobId = `studio-reel-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `aifeedhq-${jobId}-`));
  const audioPath = path.join(tempDir, 'reel-voice.mp3');
  const voiceSpeed =
    typeof params.voiceSpeed === 'number' && Number.isFinite(params.voiceSpeed)
      ? Math.min(1.25, Math.max(0.85, params.voiceSpeed))
      : 1;

  try {
    const resolveSlideFrame = async (
      slide: (typeof params.slides)[number],
      index: number,
    ): Promise<{ imagePath: string; weight: number }> => {
      const narrationWords = slide.narration?.trim()
        ? slide.narration.trim().split(/\s+/).length
        : 0;
      const weight =
        narrationWords > 0
          ? narrationWords
          : typeof slide.durationSec === 'number' && slide.durationSec > 0
            ? slide.durationSec
            : 5;

      const resolvedPath = await resolveManagedOrRemoteAsset({
        localOrStoredPath: slide.imagePath,
        url: slide.imageUrl,
        imageDataUrl: slide.imageDataUrl,
        fallbackExt: 'jpg',
        prefix: `slide-${index}`,
        tempDir,
      });

      if (!resolvedPath) {
        throw new AppError(`Slide ${index + 1} image could not be resolved`, 400, 'VALIDATION_ERROR');
      }
      return { imagePath: resolvedPath, weight };
    };

    const resolveWatermarkPath = async (): Promise<string | null> => {
      if (!params.watermark) return null;
      return resolveManagedOrRemoteAsset({
        localOrStoredPath: params.watermark.imagePath,
        url: params.watermark.imageUrl,
        imageDataUrl: params.watermark.imageDataUrl,
        fallbackExt: 'png',
        prefix: 'watermark-logo',
        tempDir,
      });
    };

    const resolveMusicPath = async (): Promise<string | null> => {
      if (!params.audioMix?.musicPath && !params.audioMix?.musicUrl) return null;
      return resolveManagedOrRemoteAsset({
        localOrStoredPath: params.audioMix.musicPath,
        url: params.audioMix.musicUrl,
        fallbackExt: 'mp3',
        prefix: 'bg-music',
        tempDir,
      });
    };

    const [resolvedFrames, audioTimeline, watermarkPath, customMusicPath] = await Promise.all([
      Promise.all(params.slides.map((slide, idx) => resolveSlideFrame(slide, idx))),
      synthesizeReelAudioTimeline({
        cleanScript,
        items: params.slides,
        audioPath,
        tempDir,
        voiceSpeed,
        voiceOverride: params.voiceOverride,
      }),
      resolveWatermarkPath(),
      resolveMusicPath(),
    ]);

    const slideSpecs: ReelSlideRenderSpec[] = resolvedFrames.map((frame, idx) => ({
      imagePath: frame.imagePath,
      durationSec: audioTimeline.sceneDurationsSec[idx] || frame.weight,
      motion: params.slides[idx]?.motion,
      fitMode: params.slides[idx]?.fitMode,
    }));

    const filename = `${jobId}.mp4`;
    const outputPath = path.join(UPLOADS_VIDEOS_DIR, filename);
    await renderReelVideo({
      imagePaths: resolvedFrames.map((r) => r.imagePath),
      audioPath,
      subtitlesText: cleanScript,
      outputPath,
      tempDir,
      sceneDurationsSec: audioTimeline.sceneDurationsSec,
      slideSpecs,
      transition: params.transition || 'fade',
      defaultMotion: params.defaultMotion || 'auto',
      subtitleOptions: {
        ...params.subtitleOptions,
        segments: audioTimeline.subtitleSegments,
      },
      hookOverlay: params.hookOverlay,
      colorLook: params.colorLook,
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
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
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
}): Promise<{ mediaUrl: string; mediaPath: string }> {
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
    const [audioTimeline, watermarkPath, customMusicPath, resolvedSceneImages] = await Promise.all([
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
            return {
              imagePath: resolvedClosed || undefined,
              halfImagePath: resolvedHalf || undefined,
              talkImagePath: resolvedOpen || undefined,
            };
          }
          if (isBuiltInCharacterId(sc.presetCharacterId)) {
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
            return {
              imagePath: resolvedBase,
              halfImagePath: undefined,
              talkImagePath: resolvedTalk,
            };
          }
          return {
            imagePath: undefined,
            halfImagePath: undefined,
            talkImagePath: undefined,
          };
        }),
      ),
    ]);

    const resolvedScenes = params.scenes.map((sc, idx) => {
      const sceneVisualPath = isBuiltInFinanceSceneId(sc.sceneVisualId)
        ? resolveFinanceSceneAssetPath(sc.sceneVisualId)
        : undefined;
      const visualEffect: ReelSceneVisualEffect | undefined =
        sc.visualEffect && VALID_SCENE_EFFECTS.has(sc.visualEffect)
          ? sc.visualEffect
          : undefined;
      return {
        ...sc,
        imagePath: resolvedSceneImages[idx]?.imagePath,
        halfImagePath: resolvedSceneImages[idx]?.halfImagePath,
        talkImagePath: resolvedSceneImages[idx]?.talkImagePath,
        sceneVisualPath,
        visualEffect,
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
}): Promise<GeneratedContentOutput> {
  const plan = await generatePostPlan({
    brainContent: params.brainContent,
    postType: params.postType,
    topic: params.topic,
  });

  if (params.postType === 'Text') {
    return {
      postType: params.postType,
      topic: params.topic,
      caption: plan.caption,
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
    const prompts =
      plan.scenes && plan.scenes.length > 0
        ? plan.scenes.slice(0, 4).map((s) => s.visualPrompt || params.topic)
        : [params.topic, `${params.topic} — key takeaway`];

    const images = await Promise.all(
      prompts.map((prompt, i) =>
        generateVisualWithHeadline({
          prompt,
          headline: i === 0 ? plan.headline || params.topic : undefined,
        }),
      ),
    );
    const mediaUrls = images.map((img) => img.publicUrl);
    const firstPath = images[0]?.filePath || '';
    const usedImgModel = images.find((img) => Boolean(img.model))?.model || '';
    const totalImgCost = images.reduce((acc, img) => acc + img.costUsd, 0);
    const anyEstimated = images.some((img) => img.costIsEstimated);

    return {
      postType: params.postType,
      topic: params.topic,
      caption: plan.caption,
      mediaPath: firstPath,
      mediaUrl: mediaUrls[0] || '',
      mediaUrls,
      usedTextModel: plan.model || '',
      usedImageModel: usedImgModel,
      generationCostUsd: totalImgCost + DEFAULT_TEXT_PLAN_EST_USD,
      costIsEstimated: anyEstimated,
      plan,
    };
  }

  const jobId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `aifeedhq-${jobId}-`));

  async function generateVideoFramesAndSpeech(options: {
    prefix: 'reel' | 'long';
    aspectRatio: '9:16' | '16:9';
    defaultDurationSec: number;
  }) {
    const scenes =
      plan.scenes && plan.scenes.length > 0
        ? plan.scenes
        : [
            {
              visualPrompt: params.topic,
              narration: plan.caption,
              durationSec: options.defaultDurationSec,
            },
          ];

    const narration =
      plan.voiceoverScript?.trim() ||
      scenes.map((s) => s.narration).filter(Boolean).join(' ') ||
      plan.caption;
    const audioPath = path.join(tempDir, `${options.prefix}-voice.mp3`);

    const [frameResults] = await Promise.all([
      Promise.all(
        scenes.map(async (scene, i) => {
          const framePath = path.join(tempDir, `${options.prefix}-scene-${i}.png`);
          const genImg = await generateImage({
            prompt: scene.visualPrompt || params.topic,
            aspectRatio: options.aspectRatio,
            outputFilePath: framePath,
          });
          return {
            imagePath: framePath,
            durationSec: scene.durationSec || options.defaultDurationSec,
            model: genImg.model || '',
            costUsd: genImg.costUsd ?? 0,
            costIsEstimated: genImg.costIsEstimated !== false,
          };
        }),
      ),
      synthesizeSpeech(narration, audioPath, params.voiceOverride),
    ]);

    return {
      renderedScenes: frameResults.map((r) => ({
        imagePath: r.imagePath,
        durationSec: r.durationSec,
      })),
      imagePaths: frameResults.map((r) => r.imagePath),
      audioPath,
      narration,
      usedImgModel: frameResults.find((r) => Boolean(r.model))?.model || '',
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
        const [genImg] = await Promise.all([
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

    if (params.postType === 'Reel') {
      const assets = await generateVideoFramesAndSpeech({
        prefix: 'reel',
        aspectRatio: '9:16',
        defaultDurationSec: 8,
      });

      const filename = `reel-${jobId}.mp4`;
      const outputPath = path.join(UPLOADS_VIDEOS_DIR, filename);
      await renderReelVideo({
        imagePaths: assets.imagePaths,
        audioPath: assets.audioPath,
        subtitlesText: assets.narration,
        outputPath,
        tempDir,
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
        generationCostUsd: assets.totalImgCost + DEFAULT_TEXT_PLAN_EST_USD,
        costIsEstimated: assets.anyEstimated,
        plan,
      };
    }

    // Long_Video (16:9)
    const assets = await generateVideoFramesAndSpeech({
      prefix: 'long',
      aspectRatio: '16:9',
      defaultDurationSec: 10,
    });

    const filename = `video-${jobId}.mp4`;
    const outputPath = path.join(UPLOADS_VIDEOS_DIR, filename);
    await renderLongVideo({
      scenes: assets.renderedScenes,
      audioPath: assets.audioPath,
      outputPath,
      tempDir,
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
      generationCostUsd: assets.totalImgCost + DEFAULT_TEXT_PLAN_EST_USD,
      costIsEstimated: assets.anyEstimated,
      plan,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
