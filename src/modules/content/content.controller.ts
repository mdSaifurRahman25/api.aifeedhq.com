import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { releasePostQuota, reservePostQuota } from '../billing/quota.service.js';
import { GoogleConfigError } from '../google/googleAuth.service.js';
import { PostType } from '../posts/posts.model.js';
import {
  generateContentForPost,
  getMediaCapabilities,
  resolveBrainContentForGeneration,
} from './content.service.js';
import { serializeCapabilities, serializeGeneratedContent } from './content.view.js';
import { AiConfigError } from './textGenerator.service.js';

const VALID_TYPES = new Set<PostType>([
  'Text',
  'Image',
  'Reel',
  'Story',
  'Long_Video',
]);

export async function getCapabilitiesHandler(req: Request, res: Response): Promise<void> {
  try {
    const capabilities = await getMediaCapabilities();
    sendApiSuccess(req, res, serializeCapabilities(capabilities));
  } catch (err) {
    sendControllerError(res, err, 'Failed to detect media capabilities');
  }
}

export async function generateContentHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = req.body as Partial<{
      workspaceId: string;
      postType: PostType;
      topic: string;
      brainText: string;
    }>;

    const postType = body.postType && VALID_TYPES.has(body.postType) ? body.postType : 'Text';
    const topic = body.topic?.trim() || '';
    if (!topic) {
      throw new AppError('topic is required', 400, 'VALIDATION_ERROR');
    }

    // Atomically reserve 1 post quota unit BEFORE running AI/FFmpeg generation
    await reservePostQuota(req.tenant!.id);

    try {
      const brainContent = await resolveBrainContentForGeneration({
        tenantId: req.tenant!.id,
        workspaceId: body.workspaceId,
        brainText: body.brainText,
      });

      const result = await generateContentForPost({
        postType,
        topic,
        brainContent,
      });

      sendApiSuccess(req, res, serializeGeneratedContent(result));
    } catch (genErr) {
      if (genErr instanceof AiConfigError || genErr instanceof GoogleConfigError) {
        await releasePostQuota(req.tenant!.id);
      }
      throw genErr;
    }
  } catch (err) {
    sendControllerError(res, err, 'Content generation failed');
  }
}
