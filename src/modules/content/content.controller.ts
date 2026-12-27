import mongoose from 'mongoose';
import { Request, Response } from 'express';
import { assertChannelSupportsPostType } from '../../channels/registry.js';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { getEffectiveAiPlatformSettings } from '../admin/platformSettings.service.js';
import { debitTenantCredits, refundTenantCredits } from '../billing/credit.service.js';
import { releasePostQuota, reservePostQuota } from '../billing/quota.service.js';
import { assertContentPolicyAllowed } from '../moderation/contentPolicy.service.js';
import { SocialChannel } from '../channels/channels.model.js';
import { GoogleConfigError } from '../google/googleAuth.service.js';
import { PostType } from '../posts/posts.model.js';
import { resolveTenantWorkspace } from '../workspaces/workspaces.service.js';
import {
  generateContentForPost,
  getMediaCapabilities,
  resolveBrainContentForGeneration,
} from './content.service.js';
import { serializeCapabilities, serializeGeneratedContent } from './content.view.js';
import { AiConfigError } from './textGenerator.service.js';
import { resolveWorkspaceVoiceOverride } from './tts.service.js';

const VALID_TYPES = new Set<PostType>([
  'Text',
  'Image',
  'Carousel',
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
      channelId: string;
      postType: PostType;
      topic: string;
      brainText: string;
    }>;

    const postType = body.postType && VALID_TYPES.has(body.postType) ? body.postType : 'Text';
    const topic = body.topic?.trim() || '';
    if (!topic) {
      throw new AppError('topic is required', 400, 'VALIDATION_ERROR');
    }

    assertContentPolicyAllowed({ topic });

    let resolvedWorkspaceId = body.workspaceId;
    if (body.channelId) {
      if (!mongoose.Types.ObjectId.isValid(body.channelId)) {
        throw new AppError('Invalid channelId', 400, 'VALIDATION_ERROR');
      }
      const channel = await SocialChannel.findOne({
        _id: body.channelId,
        tenantId: req.tenant!.id,
      });
      if (!channel) {
        throw new AppError('SocialChannel not found', 404, 'NOT_FOUND');
      }
      assertChannelSupportsPostType(channel.platform, postType);
      if (!resolvedWorkspaceId && channel.workspaceId) {
        resolvedWorkspaceId = String(channel.workspaceId);
      }
    }

    // Atomically reserve 1 post quota unit BEFORE running AI/FFmpeg generation
    await reservePostQuota(req.tenant!.id);

    let debitKey = '';
    if (postType !== 'Text') {
      const settings = await getEffectiveAiPlatformSettings();
      const cp = settings.creditPricing;
      const creditsNeeded =
        postType === 'Long_Video'
          ? Math.max(1, cp.longVideoBase)
          : postType === 'Reel'
            ? Math.max(1, cp.reel2dBase)
            : postType === 'Carousel'
              ? Math.max(1, cp.imageGenerate * 2)
              : Math.max(1, cp.imageGenerate);
      debitKey = `content-gen:${req.tenant!.id}:${Date.now()}`;
      try {
        await debitTenantCredits({
          tenantId: req.tenant!.id,
          userId: req.auth?.user.id,
          amount: creditsNeeded,
          action: `content_generate_${postType.toLowerCase()}`,
          idempotencyKey: debitKey,
          referenceType: postType,
          description: `Generated ${postType}: ${topic.slice(0, 50)}`,
        });
      } catch (creditErr) {
        await releasePostQuota(req.tenant!.id).catch(() => undefined);
        throw creditErr;
      }
    }

    try {
      const workspace = await resolveTenantWorkspace(req.tenant!.id, resolvedWorkspaceId);
      const brainContent = await resolveBrainContentForGeneration({
        tenantId: req.tenant!.id,
        workspaceId: resolvedWorkspaceId,
        brainText: body.brainText,
      });
      const voiceOverride = await resolveWorkspaceVoiceOverride(workspace, postType);

      const result = await generateContentForPost({
        postType,
        topic,
        brainContent,
        voiceOverride,
      });

      sendApiSuccess(req, res, serializeGeneratedContent(result));
    } catch (genErr) {
      if (debitKey) {
        await refundTenantCredits({
          tenantId: req.tenant!.id,
          userId: req.auth?.user.id,
          originalIdempotencyKey: debitKey,
          reason: `Auto-refunded credit(s) after ${postType} generation failure.`,
        }).catch(() => undefined);
      }
      if (genErr instanceof AiConfigError || genErr instanceof GoogleConfigError) {
        await releasePostQuota(req.tenant!.id);
      }
      throw genErr;
    }
  } catch (err) {
    sendControllerError(res, err, 'Content generation failed');
  }
}
