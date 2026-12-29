import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { ImageAspectRatio } from '../content/imageGenerator.service.js';
import { PostType } from '../posts/posts.model.js';
import {
  CarouselGenerationMode,
  generateStudioCarouselWithCredits,
  generateStudioImageWithCredits,
  generateStudioTextDraft,
  getStudioCreditEstimate,
  regenerateStudioCarouselSlideWithCredits,
  uploadStudioMediaBatch,
} from './studio.service.js';
import {
  estimateStudioVideoCredits,
  planStudioVideoScript,
  processRecordedStudioVoice,
  queueStudioVideoJob,
  StudioVideoSceneInput,
  uploadEphemeralStudioVideoMedia,
  VideoVisualMode,
  VideoVoiceSource,
} from './studioVideo.service.js';
import type { Character3dId } from '../content/character3d.service.js';
import type { HyperFramesTemplateId } from '../content/hyperframes.service.js';
import { LongVideoResolution, LongVideoSubtitleStyle, ReelMotionBackdropTheme } from '../content/ffmpeg.service.js';

export async function studioEstimateHandler(req: Request, res: Response): Promise<void> {
  try {
    const postType = (typeof req.query.postType === 'string'
      ? req.query.postType
      : 'Image') as PostType;
    const slideCount = Number(req.query.slideCount) || 5;
    const mode = req.query.mode === 'ai_artwork' ? 'ai_artwork' : 'smart_design';
    const estimate = await getStudioCreditEstimate({
      tenantId: req.tenant!.id,
      postType,
      slideCount,
      mode,
    });
    sendApiSuccess(req, res, estimate);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load studio credit estimate');
  }
}

export async function studioGenerateTextHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      topic?: string;
      instructions?: string;
      visualStyle?: string;
      followUpCommentCount?: number | 'auto';
    };
    if (!body.workspaceId || !body.topic?.trim()) {
      throw new AppError('workspaceId and topic are required', 400, 'VALIDATION_ERROR');
    }
    const result = await generateStudioTextDraft({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId,
      topic: body.topic,
      instructions: body.instructions,
      visualStyle: body.visualStyle,
      followUpCommentCount: body.followUpCommentCount,
    });
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to generate Text draft');
  }
}

export async function studioGenerateImageHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      topic?: string;
      aspectRatio?: ImageAspectRatio;
      headlineMode?: 'clean' | 'ai_text';
      visualStyle?: string;
      colorMood?: string;
      instructions?: string;
      referenceImages?: string[];
      ownershipConfirmed?: boolean;
      regenerateImageOnly?: boolean;
      existingCaption?: string;
      existingHeadline?: string;
      followUpCommentCount?: number | 'auto';
      existingFollowUpComments?: string[];
    };
    if (!body.workspaceId || !body.topic?.trim()) {
      throw new AppError('workspaceId and topic are required', 400, 'VALIDATION_ERROR');
    }
    const result = await generateStudioImageWithCredits({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId,
      topic: body.topic,
      aspectRatio: body.aspectRatio,
      headlineMode: body.headlineMode,
      visualStyle: body.visualStyle,
      colorMood: body.colorMood,
      instructions: body.instructions,
      referenceImages: body.referenceImages,
      ownershipConfirmed: body.ownershipConfirmed,
      regenerateImageOnly: body.regenerateImageOnly,
      existingCaption: body.existingCaption,
      existingHeadline: body.existingHeadline,
      followUpCommentCount: body.followUpCommentCount,
      existingFollowUpComments: body.existingFollowUpComments,
    });
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to generate Studio image');
  }
}

export async function studioGenerateCarouselHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      topic?: string;
      slideCount?: number;
      aspectRatio?: ImageAspectRatio;
      mode?: CarouselGenerationMode;
      templateId?: HyperFramesTemplateId;
      backdropTheme?: ReelMotionBackdropTheme;
      headlineMode?: 'clean' | 'ai_text';
      visualStyle?: string;
      colorMood?: string;
      instructions?: string;
      referenceImages?: string[];
      ownershipConfirmed?: boolean;
    };
    if (!body.workspaceId || !body.topic?.trim()) {
      throw new AppError('workspaceId and topic are required', 400, 'VALIDATION_ERROR');
    }
    const result = await generateStudioCarouselWithCredits({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId,
      topic: body.topic,
      slideCount: body.slideCount,
      aspectRatio: body.aspectRatio,
      mode: body.mode,
      templateId: body.templateId,
      backdropTheme: body.backdropTheme,
      headlineMode: body.headlineMode,
      visualStyle: body.visualStyle,
      colorMood: body.colorMood,
      instructions: body.instructions,
      referenceImages: body.referenceImages,
      ownershipConfirmed: body.ownershipConfirmed,
    });
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to generate Carousel slides');
  }
}

export async function studioRegenerateCarouselSlideHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      topic?: string;
      slideIndex?: number;
      aspectRatio?: ImageAspectRatio;
      mode?: CarouselGenerationMode;
      templateId?: HyperFramesTemplateId;
      backdropTheme?: ReelMotionBackdropTheme;
      headlineMode?: 'clean' | 'ai_text';
      visualPrompt?: string;
      headline?: string;
      bodyText?: string;
      consistencyNote?: string;
      visualStyle?: string;
      colorMood?: string;
      instructions?: string;
      referenceImages?: string[];
      ownershipConfirmed?: boolean;
    };
    if (!body.workspaceId || !body.topic?.trim()) {
      throw new AppError('workspaceId and topic are required', 400, 'VALIDATION_ERROR');
    }
    const result = await regenerateStudioCarouselSlideWithCredits({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId,
      topic: body.topic,
      slideIndex: Math.max(0, Math.round(Number(body.slideIndex) || 0)),
      aspectRatio: body.aspectRatio,
      mode: body.mode,
      templateId: body.templateId,
      backdropTheme: body.backdropTheme,
      headlineMode: body.headlineMode,
      visualPrompt: body.visualPrompt,
      headline: body.headline,
      bodyText: body.bodyText,
      consistencyNote: body.consistencyNote,
      visualStyle: body.visualStyle,
      colorMood: body.colorMood,
      instructions: body.instructions,
      referenceImages: body.referenceImages,
      ownershipConfirmed: body.ownershipConfirmed,
    });
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to regenerate Carousel slide');
  }
}

export async function studioUploadBatchHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      postType?: PostType;
      items?: Array<{ dataUrl: string }>;
    };
    const result = await uploadStudioMediaBatch({
      tenantId: req.tenant!.id,
      postType: body.postType || 'Carousel',
      items: body.items || [],
    });
    sendApiSuccess(req, res, result, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to upload finalized studio media');
  }
}

export async function studioVideoVoiceRecordHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      topic?: string;
      postType?: 'Reel' | 'Long_Video';
      audioDataUrl?: string;
    };
    if (!body.workspaceId || !body.topic?.trim() || !body.audioDataUrl) {
      throw new AppError(
        'workspaceId, topic, and audioDataUrl are required',
        400,
        'VALIDATION_ERROR',
      );
    }
    const result = await processRecordedStudioVoice({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId,
      topic: body.topic,
      postType: body.postType === 'Long_Video' ? 'Long_Video' : 'Reel',
      audioDataUrl: body.audioDataUrl,
    });
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to clean and transcribe recorded voice');
  }
}

export async function studioVideoPlanScriptHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      postType?: 'Reel' | 'Long_Video';
      topic?: string;
      instructions?: string;
      visualMode?: VideoVisualMode;
    };
    if (!body.workspaceId || !body.topic?.trim()) {
      throw new AppError('workspaceId and topic are required', 400, 'VALIDATION_ERROR');
    }
    const result = await planStudioVideoScript({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId,
      postType: body.postType === 'Long_Video' ? 'Long_Video' : 'Reel',
      topic: body.topic,
      instructions: body.instructions,
      visualMode: body.visualMode || 'hyperframes_motion',
    });
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to plan studio video script');
  }
}

export async function studioVideoEstimateHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      postType?: 'Reel' | 'Long_Video';
      voiceSource?: VideoVoiceSource;
      voiceoverScript?: string;
      scenes?: StudioVideoSceneInput[];
    };
    if (!body.workspaceId) {
      throw new AppError('workspaceId is required', 400, 'VALIDATION_ERROR');
    }
    const result = await estimateStudioVideoCredits({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      postType: body.postType === 'Long_Video' ? 'Long_Video' : 'Reel',
      voiceSource: body.voiceSource === 'recorded' ? 'recorded' : 'ai',
      voiceoverScript: body.voiceoverScript,
      scenes: Array.isArray(body.scenes) ? body.scenes : [],
    });
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to estimate video studio credits');
  }
}

export async function studioVideoUploadEphemeralHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const mediaKind = req.headers['x-media-kind'] === 'clip' ? 'clip' : 'image';
    const contentType = String(req.headers['content-type'] || '');
    if (!Buffer.isBuffer(req.body) || req.body.byteLength === 0) {
      throw new AppError(
        'Send raw binary file payload with Content-Type header (video/mp4 or image/png).',
        400,
        'VALIDATION_ERROR',
      );
    }
    const result = await uploadEphemeralStudioVideoMedia({
      mediaKind,
      mimeType: contentType,
      buffer: req.body,
    });
    sendApiSuccess(req, res, result, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to upload ephemeral studio media');
  }
}

export async function studioVideoQueueHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      channelIds?: string[];
      postType?: 'Reel' | 'Long_Video';
      topic?: string;
      caption?: string;
      voiceSource?: VideoVoiceSource;
      customAudioPath?: string;
      customAudioUrl?: string;
      voiceoverScript?: string;
      visualMode?: VideoVisualMode;
      character3dId?: Character3dId;
      scenes?: StudioVideoSceneInput[];
      resolution?: LongVideoResolution;
      subtitleStyle?: LongVideoSubtitleStyle;
      subtitlePosition?: 'bottom' | 'center' | 'top';
      backdropTheme?: ReelMotionBackdropTheme;
      templateId?: HyperFramesTemplateId;
      musicPreset?: 'none' | 'ambient_warm' | 'ambient_calm' | 'custom';
      logoUrl?: string;
      logoPath?: string;
      publishNow?: boolean;
      scheduledTime?: string;
    };

    const channelIds = Array.isArray(body.channelIds)
      ? body.channelIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
      : [];

    if (!body.workspaceId || channelIds.length === 0 || !body.topic?.trim()) {
      throw new AppError(
        'workspaceId, channelIds, and topic are required',
        400,
        'VALIDATION_ERROR',
      );
    }

    const parsedSchedule = body.scheduledTime ? new Date(body.scheduledTime) : undefined;
    if (parsedSchedule && Number.isNaN(parsedSchedule.getTime())) {
      throw new AppError('Invalid scheduledTime ISO string', 400, 'VALIDATION_ERROR');
    }

    const result = await queueStudioVideoJob({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId,
      channelIds,
      postType: body.postType === 'Long_Video' ? 'Long_Video' : 'Reel',
      topic: body.topic,
      caption: body.caption || body.topic,
      voiceSource: body.voiceSource === 'recorded' ? 'recorded' : 'ai',
      customAudioPath: body.customAudioPath,
      customAudioUrl: body.customAudioUrl,
      voiceoverScript: body.voiceoverScript,
      visualMode: body.visualMode || 'hyperframes_motion',
      character3dId: body.character3dId,
      scenes: Array.isArray(body.scenes) ? body.scenes : [],
      resolution: body.resolution,
      subtitleStyle: body.subtitleStyle,
      subtitlePosition: body.subtitlePosition,
      backdropTheme: body.backdropTheme,
      templateId: body.templateId,
      musicPreset: body.musicPreset,
      logoUrl: body.logoUrl,
      logoPath: body.logoPath,
      publishNow: body.publishNow !== false,
      scheduledTime: parsedSchedule,
    });

    sendApiSuccess(
      req,
      res,
      {
        count: result.jobs.length,
        jobIds: result.jobs.map((j) => j._id.toString()),
        creditsCharged: result.creditsCharged,
        wallet: result.wallet,
      },
      201,
    );
  } catch (err) {
    sendControllerError(res, err, 'Failed to queue background video render');
  }
}
