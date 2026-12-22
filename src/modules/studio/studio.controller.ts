import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { ImageAspectRatio } from '../content/imageGenerator.service.js';
import { PostType } from '../posts/posts.model.js';
import {
  generateStudioCarouselWithCredits,
  generateStudioImageWithCredits,
  generateStudioTextDraft,
  getStudioCreditEstimate,
  regenerateStudioCarouselSlideWithCredits,
  uploadStudioMediaBatch,
} from './studio.service.js';

export async function studioEstimateHandler(req: Request, res: Response): Promise<void> {
  try {
    const postType = (typeof req.query.postType === 'string'
      ? req.query.postType
      : 'Image') as PostType;
    const slideCount = Number(req.query.slideCount) || 5;
    const estimate = await getStudioCreditEstimate({
      tenantId: req.tenant!.id,
      postType,
      slideCount,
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
      headlineMode?: 'clean' | 'ai_text';
      visualPrompt?: string;
      headline?: string;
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
      headlineMode: body.headlineMode,
      visualPrompt: body.visualPrompt,
      headline: body.headline,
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
