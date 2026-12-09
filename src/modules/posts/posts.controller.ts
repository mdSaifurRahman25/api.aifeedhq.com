import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { PostType } from './posts.model.js';
import {
  cancelQueuedInAppPost,
  executeInstantPostJobs,
  generateInAppPostPreview,
  generateMotionReelScriptsInApp,
  generateReelSlideImageInApp,
  generateReelSlideScriptsInApp,
  getDashboardMetrics,
  listPostLogs,
  renderMotionReelStudioVideoInApp,
  renderReelStudioVideoInApp,
  scheduleBulkInAppPosts,
  suggestWorkspaceTopics,
  triggerManualPostSync,
  updateQueuedInAppPost,
  uploadStudioAudioAsset,
  uploadStudioMediaAsset,
} from './posts.service.js';
import {
  MotionGraphicRenderScene,
  ReelCharacterLayoutPreset,
  ReelColorLook,
  ReelFitMode,
  ReelHookOverlayOptions,
  ReelMotionBackdropTheme,
  ReelMotionEffect,
  ReelMotionStageMode,
  ReelMusicPreset,
  ReelSubtitleOptions,
  ReelTransitionType,
  ReelWatermarkOptions,
} from '../content/ffmpeg.service.js';
import { ImageAspectRatio } from '../content/imageGenerator.service.js';
import { serializePostJob, serializePostLogs, serializeSyncSummary } from './posts.view.js';

function isPlatformTelemetryRole(req: Request): boolean {
  const role = req.auth?.user.platformRole;
  return role === 'SUPER_ADMIN' || role === 'PLATFORM_OPERATOR';
}

const VALID_TYPES = new Set<PostType>([
  'Text',
  'Image',
  'Carousel',
  'Reel',
  'Story',
  'Long_Video',
]);

function parseOptionalIsoDate(raw?: string): Date | undefined {
  if (!raw) return undefined;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError('Invalid scheduledTime ISO string', 400, 'VALIDATION_ERROR');
  }
  return parsed;
}

export async function schedulePostHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      channelId?: string;
      channelIds?: string[];
      postType?: PostType;
      topic?: string;
      caption?: string;
      mediaPath?: string;
      mediaUrl?: string;
      scheduledTime?: string;
      publishNow?: boolean;
    };

    const channelIds = Array.isArray(body.channelIds)
      ? body.channelIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
      : body.channelId
        ? [body.channelId]
        : [];

    if (!body.workspaceId || channelIds.length === 0 || !body.topic?.trim()) {
      throw new AppError(
        'workspaceId, channelId (or channelIds), and topic are required',
        400,
        'VALIDATION_ERROR',
      );
    }

    const postType =
      body.postType && VALID_TYPES.has(body.postType) ? body.postType : 'Text';

    const publishNow = body.publishNow === true;
    const scheduledTime = publishNow
      ? new Date()
      : parseOptionalIsoDate(body.scheduledTime) ?? new Date();

    const createdJobs = await scheduleBulkInAppPosts({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId,
      channelIds,
      items: [
        {
          postType,
          topic: body.topic,
          caption: body.caption,
          mediaPath: body.mediaPath,
          mediaUrl: body.mediaUrl,
          scheduledTime,
        },
      ],
    });

    const jobs = publishNow ? await executeInstantPostJobs(createdJobs) : createdJobs;
    const includeTelemetry = isPlatformTelemetryRole(req);
    const serializedJobs = jobs.map((j) => serializePostJob(j, includeTelemetry));
    sendApiSuccess(
      req,
      res,
      { job: serializedJobs[0], jobs: serializedJobs, count: serializedJobs.length },
      201,
    );
  } catch (err) {
    sendControllerError(res, err, 'Failed to schedule post');
  }
}

export async function scheduleBulkPostsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      channelId?: string;
      channelIds?: string[];
      items?: Array<{
        postType?: PostType;
        topic?: string;
        caption?: string;
        mediaPath?: string;
        mediaUrl?: string;
        scheduledTime?: string;
      }>;
    };

    const channelIds = Array.isArray(body.channelIds)
      ? body.channelIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
      : body.channelId
        ? [body.channelId]
        : [];

    if (!body.workspaceId || channelIds.length === 0 || !Array.isArray(body.items)) {
      throw new AppError(
        'workspaceId, channelIds, and items array are required',
        400,
        'VALIDATION_ERROR',
      );
    }

    const normalizedItems = body.items.map((item) => ({
      postType: item.postType && VALID_TYPES.has(item.postType) ? item.postType : 'Text',
      topic: String(item.topic || ''),
      caption: item.caption,
      mediaPath: item.mediaPath,
      mediaUrl: item.mediaUrl,
      scheduledTime: parseOptionalIsoDate(item.scheduledTime) ?? new Date(),
    }));

    const jobs = await scheduleBulkInAppPosts({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId,
      channelIds,
      items: normalizedItems,
    });

    const includeTelemetry = isPlatformTelemetryRole(req);
    const serializedJobs = jobs.map((j) => serializePostJob(j, includeTelemetry));
    sendApiSuccess(req, res, { jobs: serializedJobs, count: serializedJobs.length }, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to bulk schedule posts');
  }
}

export async function generatePostPreviewHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      postType?: PostType;
      topic?: string;
      instructions?: string;
      visualStyle?: string;
      colorMood?: string;
      headlineMode?: 'clean' | 'ai_text';
      referenceImages?: string[];
      aspectRatio?: ImageAspectRatio;
      reelMode?: 'slides' | 'motion';
      regenerateImageOnly?: boolean;
      existingCaption?: string;
      existingHeadline?: string;
    };

    if (!body.workspaceId || !body.topic?.trim()) {
      throw new AppError(
        'workspaceId and topic are required to generate a post preview',
        400,
        'VALIDATION_ERROR',
      );
    }

    const postType =
      body.postType && VALID_TYPES.has(body.postType) ? body.postType : 'Text';

    const preview = await generateInAppPostPreview({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      postType,
      topic: body.topic,
      instructions: body.instructions,
      visualStyle: body.visualStyle,
      colorMood: body.colorMood,
      headlineMode: body.headlineMode,
      referenceImages: body.referenceImages,
      aspectRatio: body.aspectRatio,
      reelMode: body.reelMode,
      regenerateImageOnly: body.regenerateImageOnly,
      existingCaption: body.existingCaption,
      existingHeadline: body.existingHeadline,
    });

    sendApiSuccess(req, res, { preview });
  } catch (err) {
    sendControllerError(res, err, 'Failed to generate post preview');
  }
}

export async function uploadPostMediaHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      dataUrl?: string;
      postType?: PostType;
    };

    if (!body.dataUrl?.trim()) {
      throw new AppError('dataUrl image payload is required', 400, 'VALIDATION_ERROR');
    }

    const postType =
      body.postType && VALID_TYPES.has(body.postType) ? body.postType : 'Image';

    const uploaded = await uploadStudioMediaAsset({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      dataUrl: body.dataUrl,
      postType,
    });

    sendApiSuccess(req, res, uploaded, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to upload finalized studio media');
  }
}

export async function generateReelSlideScriptsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      topic?: string;
      voiceoverScript?: string;
      slideCount?: number;
      instructions?: string;
      visualStyle?: string;
      colorMood?: string;
    };
    if (!body.workspaceId || !body.topic?.trim() || !body.voiceoverScript?.trim()) {
      throw new AppError(
        'workspaceId, topic, and voiceoverScript are required',
        400,
        'VALIDATION_ERROR',
      );
    }
    const scenes = await generateReelSlideScriptsInApp({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      topic: body.topic,
      voiceoverScript: body.voiceoverScript,
      slideCount: body.slideCount,
      instructions: body.instructions,
      visualStyle: body.visualStyle,
      colorMood: body.colorMood,
    });
    sendApiSuccess(req, res, { scenes });
  } catch (err) {
    sendControllerError(res, err, 'Failed to generate Reel slide scripts');
  }
}

export async function generateReelSlideImageHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      visualPrompt?: string;
    };
    if (!body.workspaceId || !body.visualPrompt?.trim()) {
      throw new AppError(
        'workspaceId and visualPrompt are required',
        400,
        'VALIDATION_ERROR',
      );
    }
    const slide = await generateReelSlideImageInApp({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      visualPrompt: body.visualPrompt,
    });
    sendApiSuccess(req, res, slide);
  } catch (err) {
    sendControllerError(res, err, 'Failed to generate Reel slide image');
  }
}

export async function renderReelPreviewHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      voiceoverScript?: string;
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
      slides?: Array<{
        imagePath?: string;
        imageUrl?: string;
        imageDataUrl?: string;
        narration?: string;
        durationSec?: number;
        motion?: ReelMotionEffect;
        fitMode?: ReelFitMode;
      }>;
    };
    if (!body.workspaceId || !body.voiceoverScript?.trim() || !Array.isArray(body.slides)) {
      throw new AppError(
        'workspaceId, voiceoverScript, and slides array are required',
        400,
        'VALIDATION_ERROR',
      );
    }
    const rendered = await renderReelStudioVideoInApp({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      voiceoverScript: body.voiceoverScript,
      voiceSpeed: body.voiceSpeed,
      transition: body.transition,
      defaultMotion: body.defaultMotion,
      subtitleOptions: body.subtitleOptions,
      hookOverlay: body.hookOverlay,
      colorLook: body.colorLook,
      watermark: body.watermark,
      audioMix: body.audioMix,
      slides: body.slides,
    });
    sendApiSuccess(req, res, rendered, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to render Reel preview video');
  }
}

export async function generateMotionScriptsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      topic?: string;
      voiceoverScript?: string;
      sceneCount?: number;
      instructions?: string;
    };
    if (!body.workspaceId || !body.topic?.trim() || !body.voiceoverScript?.trim()) {
      throw new AppError(
        'workspaceId, topic, and voiceoverScript are required',
        400,
        'VALIDATION_ERROR',
      );
    }
    const motionScenes = await generateMotionReelScriptsInApp({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      topic: body.topic,
      voiceoverScript: body.voiceoverScript,
      sceneCount: body.sceneCount,
      instructions: body.instructions,
    });
    sendApiSuccess(req, res, { motionScenes });
  } catch (err) {
    sendControllerError(res, err, 'Failed to generate Motion Graphics scenes');
  }
}

export async function renderMotionReelPreviewHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      voiceoverScript?: string;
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
      scenes?: MotionGraphicRenderScene[];
    };
    if (!body.workspaceId || !body.voiceoverScript?.trim() || !Array.isArray(body.scenes)) {
      throw new AppError(
        'workspaceId, voiceoverScript, and scenes array are required',
        400,
        'VALIDATION_ERROR',
      );
    }
    const rendered = await renderMotionReelStudioVideoInApp({
      userId: req.auth?.user.id,
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      voiceoverScript: body.voiceoverScript,
      voiceSpeed: body.voiceSpeed,
      fixedCardDurationSec: body.fixedCardDurationSec,
      stageMode: body.stageMode,
      layoutPreset: body.layoutPreset,
      backdropTheme: body.backdropTheme,
      subtitleOptions: body.subtitleOptions,
      hookOverlay: body.hookOverlay,
      colorLook: body.colorLook,
      watermark: body.watermark,
      audioMix: body.audioMix,
      scenes: body.scenes,
    });
    sendApiSuccess(req, res, rendered, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to render Motion Graphics Reel video');
  }
}

export async function uploadReelAudioHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      dataUrl?: string;
    };
    if (!body.dataUrl?.trim()) {
      throw new AppError('dataUrl audio payload is required', 400, 'VALIDATION_ERROR');
    }
    const uploaded = await uploadStudioAudioAsset({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      dataUrl: body.dataUrl,
    });
    sendApiSuccess(req, res, uploaded, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to upload background audio');
  }
}

export async function suggestTopicsHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      count?: number;
      preferredTypes?: PostType[];
    };
    const preferredTypes = Array.isArray(body.preferredTypes)
      ? body.preferredTypes.filter((t): t is PostType => VALID_TYPES.has(t))
      : undefined;
    const items = await suggestWorkspaceTopics({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      count: body.count,
      preferredTypes,
    });
    sendApiSuccess(req, res, { items });
  } catch (err) {
    sendControllerError(res, err, 'Failed to suggest post topics');
  }
}

export async function updateQueuedPostHandler(req: Request, res: Response): Promise<void> {
  try {
    const postLogId = String(req.params.postLogId || '');
    const body = (req.body || {}) as {
      postType?: PostType;
      topic?: string;
      caption?: string;
      mediaUrl?: string;
      scheduledTime?: string;
    };

    if (body.postType && !VALID_TYPES.has(body.postType)) {
      throw new AppError('Invalid postType', 400, 'VALIDATION_ERROR');
    }

    const job = await updateQueuedInAppPost({
      tenantId: req.tenant!.id,
      postLogId,
      postType: body.postType,
      topic: body.topic,
      caption: body.caption,
      mediaUrl: body.mediaUrl,
      scheduledTime: parseOptionalIsoDate(body.scheduledTime),
    });
    sendApiSuccess(req, res, { job: serializePostJob(job, isPlatformTelemetryRole(req)) });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update queued post');
  }
}

export async function cancelQueuedPostHandler(req: Request, res: Response): Promise<void> {
  try {
    const postLogId = String(req.params.postLogId || '');
    await cancelQueuedInAppPost({
      tenantId: req.tenant!.id,
      postLogId,
    });
    sendApiSuccess(req, res, { deleted: true, id: postLogId });
  } catch (err) {
    sendControllerError(res, err, 'Failed to cancel post');
  }
}

export async function syncPostsHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      channelId?: string;
      syncAll?: boolean;
    };
    const queryWorkspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const queryChannelId =
      typeof req.query.channelId === 'string' ? req.query.channelId : undefined;

    const summary = await triggerManualPostSync({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId || queryWorkspaceId,
      channelId: body.channelId || queryChannelId,
      syncAll: body.syncAll,
    });

    sendApiSuccess(req, res, serializeSyncSummary(summary));
  } catch (err) {
    sendControllerError(res, err, 'Post sync failed', 400);
  }
}

export async function getPostLogsHandler(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const channelId =
      typeof req.query.channelId === 'string' ? req.query.channelId : undefined;
    const logs = await listPostLogs(req.tenant!.id, workspaceId, channelId);
    sendApiSuccess(req, res, serializePostLogs(logs, isPlatformTelemetryRole(req)));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load post logs');
  }
}

export async function getDashboardMetricsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const metrics = await getDashboardMetrics({
      tenantId: req.tenant!.id,
      workspaceId,
    });
    sendApiSuccess(req, res, metrics);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load dashboard metrics');
  }
}
