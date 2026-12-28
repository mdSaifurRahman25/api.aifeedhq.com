import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { claimDistributedKeyOnce } from '../../config/redis.js';
import {
  assertChannelSupportsPostType,
  getSocialChannelAdapter,
} from '../../channels/registry.js';
import { AppError } from '../../core/errors.js';
import { resolveManagedMediaLocalPath } from '../../core/storage.js';
import {
  assertSafeLocalMediaPath,
  isPublicHttpUrlSyntax,
} from '../../core/urlSecurity.js';
import { assertContentPolicyAllowed } from '../moderation/contentPolicy.service.js';
import { recordAiCostTelemetry } from '../admin/costTelemetry.service.js';
import { getEffectiveAiPlatformSettings } from '../admin/platformSettings.service.js';
import { debitTenantCredits, refundTenantCredits } from '../billing/credit.service.js';
import { reserveFreeTextDraftQuota, reservePostQuota } from '../billing/quota.service.js';
import { executeQueuedVideoStudioJob } from '../studio/studioVideo.service.js';
import {
  acquireDistributedLock,
  enqueueRedisJobId,
  releaseDistributedLock,
} from '../../core/locks.js';
import {
  annotateMetaTokenExpiryError,
  buildLast7DayWindows,
  normalizeTimeZone,
  parseZonedDateTime,
  resolveZonedDateRange,
} from '../../core/timezone.js';
import { ISocialChannel, SocialChannel } from '../channels/channels.model.js';
import {
  getDecryptedChannelToken,
  markChannelTokenExpiredIfAuthError,
  syncLegacyFacebookChannelFromWorkspace,
} from '../channels/channels.service.js';
import {
  GeneratedContentOutput,
  generateContentForPost,
  generateImageDraftAsset,
  renderMotionGraphicsReelAsset,
  saveUploadedStudioAudio,
  saveUploadedStudioMedia,
  synthesizeReelVoicePreviewAsset,
} from '../content/content.service.js';
import {
  generateZeroRepeatTopics,
  PlannerDurationDays,
  recordWorkspaceTopicHistory,
} from './topicPlanner.service.js';
import {
  MotionGraphicRenderScene,
  ReelCharacterLayoutPreset,
  ReelColorLook,
  ReelColorTuning,
  ReelHookOverlayOptions,
  ReelMotionBackdropTheme,
  ReelMotionStageMode,
  ReelMusicPreset,
  ReelSubtitleOptions,
  ReelSubtitleSegment,
  ReelWatermarkOptions,
} from '../content/ffmpeg.service.js';
import { ImageAspectRatio } from '../content/imageGenerator.service.js';
import {
  generateMotionGraphicsScript,
  generatePostPlan,
  generateTopicSuggestionsFromBrain,
  MotionGraphicScenePlanItem,
  SuggestedTopicItem,
  syncMotionGraphicsFromVoice,
} from '../content/textGenerator.service.js';
import {
  getAvailableTtsProvider,
  resolveWorkspaceVoiceOverride,
} from '../content/tts.service.js';
import { getUpcomingPendingRows, updateSheetRow } from '../google/sheets.service.js';
import { InteractionLog } from '../interactions/interactions.model.js';
import { UserProfile } from '../profile/profile.model.js';
import { resolveUserLongVideoPreferences } from '../profile/profile.service.js';
import { Tenant } from '../tenants/tenants.model.js';
import { IWorkspaceConfig, WorkspaceConfig } from '../workspaces/workspaces.model.js';
import {
  hasConfiguredWorkspaceAiBrain,
  resolveTenantWorkspace,
  resolveWorkspaceBrainContent,
  resolveWorkspaceEffectiveTimeZone,
} from '../workspaces/workspaces.service.js';
import {
  FOLLOWUP_COMMENT_MAX,
  FOLLOWUP_COMMENT_MIN,
} from '../content/textGenerator.service.js';
import { IFollowUpCommentItem, IPostLog, PostLog, PostType } from './posts.model.js';
import { SocialChannelAdapter } from '../../channels/types.js';

export interface SyncSummary {
  processed: number;
  scheduledOrPublished: number;
  failed: number;
  storiesPublished: number;
  details: Array<{
    postId: string;
    channelId?: string;
    platform?: string;
    status: string;
    fbPostId?: string;
    error?: string;
  }>;
}

export interface WorkerDrainSummary {
  workerId: string;
  claimed: number;
  published: number;
  failed: number;
  jobIds: string[];
}

export async function isTenantActive(tenantId?: string): Promise<boolean> {
  if (!tenantId) return true;
  const tenant = await Tenant.findById(tenantId).select('status').lean();
  if (!tenant) return false;
  return tenant.status === 'active';
}

/**
 * Resolves active `SocialChannel` targets for a workspace (auto-syncing legacy `fbPageId` if needed).
 */
async function resolveWorkspaceChannelsForSync(
  workspace: IWorkspaceConfig,
  options: { channelId?: string; requireAutoPost?: boolean } = {},
): Promise<ISocialChannel[]> {
  const workspaceId = workspace._id.toString();
  let channels: ISocialChannel[] = await SocialChannel.find({
    tenantId: workspace.tenantId,
    workspaceId,
    status: 'connected',
  }).sort({ createdAt: 1 });

  if (channels.length === 0 && workspace.fbPageId) {
    const synced = await syncLegacyFacebookChannelFromWorkspace(workspace);
    if (synced) channels = [synced];
  }

  if (options.channelId?.trim()) {
    channels = channels.filter((c) => c._id.toString() === options.channelId!.trim());
  } else if (options.requireAutoPost) {
    channels = channels.filter((c) => c.autoPostEnabled);
  }

  return channels;
}

/**
 * Queues an in-app scheduled post (`QUEUED`) onto a connected `SocialChannel` for Redis-coordinated workers.
 */
export async function scheduleInAppPost(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  channelId: string;
  postType: PostType;
  topic: string;
  caption?: string;
  mediaPath?: string;
  mediaUrl?: string;
  scheduledTime?: Date;
}): Promise<IPostLog> {
  const jobs = await scheduleBulkInAppPosts({
    tenantId: params.tenantId,
    userId: params.userId,
    workspaceId: params.workspaceId,
    channelIds: [params.channelId],
    items: [
      {
        postType: params.postType,
        topic: params.topic,
        caption: params.caption,
        mediaPath: params.mediaPath,
        mediaUrl: params.mediaUrl,
        scheduledTime: params.scheduledTime,
      },
    ],
  });
  return jobs[0];
}

export interface BulkScheduleItemInput {
  postType: PostType;
  topic: string;
  caption?: string;
  mediaPath?: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  studioPayload?: Record<string, unknown>;
  followUpCommentCount?: number;
  followUpComments?: Array<string | { text?: string }>;
  scheduledTime?: Date;
}

function normalizeFollowUpCommentsInput(
  raw?: Array<string | { text?: string }>,
): IFollowUpCommentItem[] {
  if (!Array.isArray(raw)) return [];
  const items: IFollowUpCommentItem[] = [];
  for (const entry of raw) {
    const text =
      typeof entry === 'string'
        ? entry.trim()
        : typeof entry?.text === 'string'
          ? entry.text.trim()
          : '';
    if (!text) continue;
    items.push({
      text,
      status: 'pending',
      remoteCommentId: '',
      error: '',
      postedAt: null,
    });
    if (items.length >= FOLLOWUP_COMMENT_MAX) break;
  }
  return items;
}

function resolveRequestedFollowUpCount(
  postType: PostType,
  rawCount?: number,
  normalizedCommentsLength = 0,
): number {
  if (postType !== 'Text' && postType !== 'Image') return 0;
  if (normalizedCommentsLength > 0) return normalizedCommentsLength;
  if (typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= FOLLOWUP_COMMENT_MIN) {
    return Math.min(FOLLOWUP_COMMENT_MAX, Math.round(rawCount));
  }
  return 0; // 0 => auto natural (2..6) at generation time
}

/**
 * Queues one or more in-app scheduled posts (`QUEUED`) across one or more connected `SocialChannel`s.
 */
export async function scheduleBulkInAppPosts(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  channelIds: string[];
  items: BulkScheduleItemInput[];
  idempotencyKey?: string;
}): Promise<IPostLog[]> {
  if (!mongoose.Types.ObjectId.isValid(params.workspaceId)) {
    throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
  }

  const cleanIdemKey = params.idempotencyKey?.trim();
  if (cleanIdemKey) {
    const claimed = await claimDistributedKeyOnce(
      `posts:idem:${params.tenantId}:${cleanIdemKey}`,
      600,
    );
    if (!claimed) {
      throw new AppError(
        'This post batch was already submitted. Duplicate request skipped.',
        409,
        'CONFLICT',
      );
    }
  }

  const uniqueChannelIds = Array.from(
    new Set(params.channelIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueChannelIds.length === 0) {
    throw new AppError('At least one channelId is required', 400, 'VALIDATION_ERROR');
  }
  for (const chId of uniqueChannelIds) {
    if (!mongoose.Types.ObjectId.isValid(chId)) {
      throw new AppError(`Invalid channelId: ${chId}`, 400, 'VALIDATION_ERROR');
    }
  }

  if (params.items.length === 0 || params.items.length > 200) {
    throw new AppError('Provide between 1 and 200 posts to queue at once', 400, 'VALIDATION_ERROR');
  }

  const [workspace, channels] = await Promise.all([
    WorkspaceConfig.findOne({ _id: params.workspaceId, tenantId: params.tenantId }),
    SocialChannel.find({
      _id: { $in: uniqueChannelIds },
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
    }),
  ]);

  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  const channelMap = new Map(channels.map((ch) => [ch._id.toString(), ch]));
  const orderedChannels: ISocialChannel[] = [];
  for (const chId of uniqueChannelIds) {
    const ch = channelMap.get(chId);
    if (!ch || ch.status === 'disconnected') {
      throw new AppError('SocialChannel not found or disconnected', 404, 'NOT_FOUND');
    }
    orderedChannels.push(ch);
  }

  for (const item of params.items) {
    if (!item.topic?.trim()) {
      throw new AppError('Every post item requires a topic', 400, 'VALIDATION_ERROR');
    }
    for (const ch of orderedChannels) {
      assertChannelSupportsPostType(ch.platform, item.postType);
    }
  }

  const validatePostMediaInput = async (item: {
    mediaPath?: string;
    mediaUrl?: string;
    mediaUrls?: string[];
  }): Promise<{
    mediaPath: string;
    mediaUrl: string;
    mediaUrls: string[];
  }> => {
    let safeMediaPath = '';
    if (item.mediaPath?.trim()) {
      safeMediaPath = await assertSafeLocalMediaPath(item.mediaPath);
    }
    const validateMediaUrl = (raw: string): string => {
      const trimmed = raw.trim();
      if (!trimmed) return '';
      if (
        trimmed.startsWith('data:image/') ||
        resolveManagedMediaLocalPath(undefined, trimmed, { allowTemp: true }) ||
        isPublicHttpUrlSyntax(trimmed)
      ) {
        return trimmed;
      }
      throw new AppError('Invalid or unauthorized mediaUrl', 400, 'VALIDATION_ERROR');
    };
    const safeMediaUrl = item.mediaUrl?.trim() ? validateMediaUrl(item.mediaUrl) : '';
    const safeMediaUrls = Array.isArray(item.mediaUrls)
      ? item.mediaUrls.map((u) => validateMediaUrl(String(u || ''))).filter(Boolean).slice(0, 10)
      : [];
    return { mediaPath: safeMediaPath, mediaUrl: safeMediaUrl, mediaUrls: safeMediaUrls };
  };

  // Duplicate Slot Guard: prevent double-queuing identical (channelId, postType, topic, scheduledTime ±60s)
  const timesMs = params.items.map((it) => (it.scheduledTime || new Date()).getTime());
  const minWindow = new Date(Math.min(...timesMs) - 60_000);
  const maxWindow = new Date(Math.max(...timesMs) + 60_000);
  const existingNearDocs = await PostLog.find({
    tenantId: params.tenantId,
    channelId: { $in: uniqueChannelIds },
    status: { $in: ['QUEUED', 'Scheduled', 'Processing', 'Published'] },
    scheduledTime: { $gte: minWindow, $lte: maxWindow },
  })
    .select('channelId postType topic scheduledTime')
    .lean();

  const seenSlots: Array<{
    channelId: string;
    postType: PostType;
    topicNorm: string;
    timeMs: number;
  }> = existingNearDocs.map((d) => ({
    channelId: String(d.channelId || ''),
    postType: d.postType,
    topicNorm: String(d.topic || '').trim().toLowerCase(),
    timeMs: new Date(d.scheduledTime).getTime(),
  }));

  const docsToInsert: Array<Record<string, unknown>> = [];
  for (const item of params.items) {
    const safeMedia = await validatePostMediaInput(item);
    const isThreadEligible = item.postType === 'Text' || item.postType === 'Image';
    const followUpComments = isThreadEligible
      ? normalizeFollowUpCommentsInput(item.followUpComments)
      : [];
    const followUpCommentCount = resolveRequestedFollowUpCount(
      item.postType,
      item.followUpCommentCount,
      followUpComments.length,
    );
    const itemTime = item.scheduledTime || new Date();
    const itemTimeMs = itemTime.getTime();
    const topicNorm = item.topic.trim().toLowerCase();

    for (const channel of orderedChannels) {
      const channelIdStr = channel._id.toString();
      const isDuplicateSlot = seenSlots.some(
        (s) =>
          s.channelId === channelIdStr &&
          s.postType === item.postType &&
          s.topicNorm === topicNorm &&
          Math.abs(s.timeMs - itemTimeMs) <= 60_000,
      );
      if (isDuplicateSlot) continue;

      seenSlots.push({
        channelId: channelIdStr,
        postType: item.postType,
        topicNorm,
        timeMs: itemTimeMs,
      });

      const postId = `APP-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      docsToInsert.push({
        tenantId: params.tenantId,
        userId: params.userId,
        workspaceId: params.workspaceId,
        channelId: channelIdStr,
        platform: channel.platform,
        fbPageId: channel.externalAccountId,
        postId,
        sheetRowIndex: 0,
        postType: item.postType,
        topic: item.topic.trim(),
        generatedContent: item.caption?.trim() || '',
        mediaPath: safeMedia.mediaPath,
        mediaUrl: safeMedia.mediaUrl,
        mediaUrls: safeMedia.mediaUrls,
        studioPayload: item.studioPayload || null,
        followUpCommentCount,
        followUpComments: followUpComments.map((c) => ({ ...c })),
        scheduledTime: itemTime,
        status: 'QUEUED',
        workerLockOwner: '',
        workerLockUntil: null,
        attemptCount: 0,
      });
    }
  }

  if (docsToInsert.length === 0) {
    throw new AppError(
      'These exact posts are already queued or scheduled for those time slots.',
      409,
      'CONFLICT',
    );
  }

  const createdJobs = (await PostLog.insertMany(docsToInsert, { ordered: true })) as unknown as IPostLog[];
  await Promise.all(createdJobs.map((job) => enqueueRedisJobId(job._id.toString())));

  await recordWorkspaceTopicHistory({
    tenantId: params.tenantId,
    workspaceId: params.workspaceId,
    source: 'post_log',
    items: params.items.map((i) => ({ postType: i.postType, topic: i.topic })),
  }).catch(() => undefined);

  return createdJobs;
}

export interface PostDraftPreview {
  postType: PostType;
  topic: string;
  caption: string;
  followUpComments?: string[];
  headline: string;
  voiceoverScript?: string;
  reelMode?: 'motion';
  motionScenes?: MotionGraphicScenePlanItem[];
  aspectRatio?: ImageAspectRatio;
  imageDataUrl?: string;
  imagePrompt?: string;
}

/**
 * Generates an editable AI draft preview without creating a PostLog or queuing/publishing yet.
 * Supports Text drafts as well as base Runware artwork drafts for Image & Story posts.
 */
export async function generateInAppPostPreview(params: {
  tenantId: string;
  userId?: string;
  workspaceId: string;
  postType: PostType;
  topic: string;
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
}): Promise<PostDraftPreview> {
  if (!mongoose.Types.ObjectId.isValid(params.workspaceId)) {
    throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
  }
  const cleanTopic = params.topic.trim();
  if (!cleanTopic) {
    throw new AppError('Topic is required to generate a post draft', 400, 'VALIDATION_ERROR');
  }

  assertContentPolicyAllowed({
    topic: cleanTopic,
    instructions: params.instructions,
    caption: params.existingCaption,
    title: params.existingHeadline,
  });

  if (params.postType === 'Text') {
    await reserveFreeTextDraftQuota(params.tenantId);
  }

  const workspace = await WorkspaceConfig.findOne({
    _id: params.workspaceId,
    tenantId: params.tenantId,
  });
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  const brain = await resolveWorkspaceBrainContent(workspace, {
    tenantId: params.tenantId,
  });

  if (params.postType === 'Image' || params.postType === 'Story') {
    const settings = await getEffectiveAiPlatformSettings();
    const imgCredits = Math.max(1, settings.creditPricing.imageGenerate);
    const debitKey = `posts-img-prev:${params.tenantId}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
    await debitTenantCredits({
      tenantId: params.tenantId,
      userId: params.userId,
      amount: imgCredits,
      action: `posts_${params.postType.toLowerCase()}_preview`,
      idempotencyKey: debitKey,
      referenceType: params.postType,
      description: `Generated ${params.postType} preview: ${cleanTopic.slice(0, 50)}`,
    });

    let draft;
    try {
      draft = await generateImageDraftAsset({
        postType: params.postType,
        topic: cleanTopic,
        brainContent: brain.content,
        instructions: params.instructions,
        visualStyle: params.visualStyle,
        colorMood: params.colorMood,
        headlineMode: params.headlineMode,
        referenceImages: params.referenceImages,
        aspectRatio: params.aspectRatio,
        regenerateImageOnly: params.regenerateImageOnly,
        existingCaption: params.existingCaption,
        existingHeadline: params.existingHeadline,
        followUpCommentCount: params.postType === 'Image' ? params.followUpCommentCount : undefined,
        existingFollowUpComments: params.existingFollowUpComments,
      });
    } catch (err) {
      await refundTenantCredits({
        tenantId: params.tenantId,
        userId: params.userId,
        originalIdempotencyKey: debitKey,
        reason: `Auto-refunded ${imgCredits} credit(s) after ${params.postType} preview failure.`,
      }).catch(() => undefined);
      throw err;
    }
    await recordAiCostTelemetry({
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      postType: params.postType,
      action: params.regenerateImageOnly ? 'image_regenerate_preview' : 'image_generate_preview',
      topic: cleanTopic,
      items: [
        {
          component: 'image',
          provider: draft.usedImageProvider || 'runware',
          model: draft.usedImageModel || '',
          units: 1,
          unitLabel: 'image',
          costUsd: draft.imageCostUsd || 0,
          isEstimated: draft.imageCostIsEstimated !== false,
        },
        {
          component: 'llm',
          provider: 'openrouter',
          model: draft.usedTextModel || '',
          units: 1,
          unitLabel: 'plan',
          costUsd: 0.0002,
          isEstimated: true,
        },
      ],
    }).catch(() => undefined);

    return {
      postType: draft.postType,
      topic: draft.topic,
      caption: draft.caption,
      ...(draft.followUpComments?.length ? { followUpComments: draft.followUpComments } : {}),
      headline: draft.headline,
      aspectRatio: draft.aspectRatio,
      imageDataUrl: draft.imageDataUrl,
      imagePrompt: draft.imagePrompt,
    };
  }

  if (params.postType === 'Reel') {
    const motionDraft = await generateMotionGraphicsScript({
      brainContent: brain.content,
      topic: cleanTopic,
      instructions: params.instructions,
    });
    return {
      postType: 'Reel',
      reelMode: 'motion',
      topic: cleanTopic,
      caption: motionDraft.caption,
      headline: cleanTopic,
      voiceoverScript: motionDraft.voiceoverScript,
      motionScenes: motionDraft.motionScenes,
    };
  }

  const plan = await generatePostPlan({
    brainContent: brain.content,
    postType: params.postType,
    topic: cleanTopic,
    instructions: params.instructions,
    visualStyle: params.visualStyle,
    followUpCommentCount: params.postType === 'Text' ? params.followUpCommentCount : undefined,
  });

  return {
    postType: params.postType,
    topic: cleanTopic,
    caption: plan.caption,
    ...(plan.followUpComments?.length ? { followUpComments: plan.followUpComments } : {}),
    headline: plan.headline || '',
  };
}

export async function generateMotionReelScriptsInApp(params: {
  tenantId: string;
  workspaceId: string;
  topic: string;
  voiceoverScript: string;
  sceneCount?: number;
  instructions?: string;
}): Promise<MotionGraphicScenePlanItem[]> {
  if (!mongoose.Types.ObjectId.isValid(params.workspaceId)) {
    throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
  }
  if (!params.topic.trim() || !params.voiceoverScript.trim()) {
    throw new AppError('topic and voiceoverScript are required', 400, 'VALIDATION_ERROR');
  }
  const workspace = await WorkspaceConfig.findOne({
    _id: params.workspaceId,
    tenantId: params.tenantId,
  });
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  const brain = await resolveWorkspaceBrainContent(workspace, { tenantId: params.tenantId });
  return syncMotionGraphicsFromVoice({
    brainContent: brain.content,
    topic: params.topic,
    voiceoverScript: params.voiceoverScript,
    sceneCount: params.sceneCount,
    instructions: params.instructions,
  });
}

export async function syncReelVoicePreviewInApp(params: {
  tenantId: string;
  userId?: string;
  workspaceId: string;
  voiceoverScript: string;
  voiceSpeed?: number;
  scenes: Array<{ narration?: string; durationSec?: number }>;
}): Promise<{
  audioUrl: string;
  audioPath: string;
  totalDurationSec: number;
  sceneDurationsSec: number[];
  subtitleSegments: ReelSubtitleSegment[];
  speechLevels: Array<0 | 1 | 2>;
}> {
  if (!mongoose.Types.ObjectId.isValid(params.workspaceId)) {
    throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
  }
  const workspace = await WorkspaceConfig.findOne({
    _id: params.workspaceId,
    tenantId: params.tenantId,
  });
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  const voiceOverride = await resolveWorkspaceVoiceOverride(workspace, 'Reel');
  const effectiveProvider = voiceOverride?.ttsProvider || getAvailableTtsProvider();
  const isPaidVoice =
    effectiveProvider === 'zeotool' ||
    effectiveProvider === 'fish-audio' ||
    effectiveProvider === 'elevenlabs';

  let voiceDebitKey = '';
  if (isPaidVoice && params.voiceoverScript?.trim()) {
    const settings = await getEffectiveAiPlatformSettings();
    const voiceCredits = Math.max(1, settings.creditPricing.reelPaidVoiceExtra || 1);
    voiceDebitKey = `posts-voice-prev:${params.tenantId}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
    await debitTenantCredits({
      tenantId: params.tenantId,
      userId: params.userId,
      amount: voiceCredits,
      action: 'posts_reel_voice_preview',
      idempotencyKey: voiceDebitKey,
      referenceType: 'Reel',
      description: `Synthesized paid TTS preview (${effectiveProvider})`,
    });
  }

  try {
    return await synthesizeReelVoicePreviewAsset({
      voiceoverScript: params.voiceoverScript,
      voiceOverride,
      voiceSpeed: params.voiceSpeed,
      items: params.scenes,
    });
  } catch (err) {
    if (voiceDebitKey) {
      await refundTenantCredits({
        tenantId: params.tenantId,
        userId: params.userId,
        originalIdempotencyKey: voiceDebitKey,
        reason: 'Auto-refunded paid TTS preview credit(s) after synthesis error.',
      }).catch(() => undefined);
    }
    throw err;
  }
}

export async function renderMotionReelStudioVideoInApp(params: {
  userId?: string;
  tenantId: string;
  workspaceId: string;
  voiceoverScript: string;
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
}): Promise<{ mediaUrl: string; mediaPath: string }> {
  if (!mongoose.Types.ObjectId.isValid(params.workspaceId)) {
    throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
  }
  const workspace = await WorkspaceConfig.findOne({
    _id: params.workspaceId,
    tenantId: params.tenantId,
  });
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  let resolvedScenesInput = params.scenes;
  const usesCustomProfile = params.scenes.some(
    (sc) => sc.presetCharacterId === 'custom-profile',
  );
  if (usesCustomProfile) {
    if (!params.userId) {
      throw new AppError(
        'Authenticated user session required to use Custom Profile Presenter.',
        401,
        'UNAUTHORIZED',
      );
    }
    const profile = await UserProfile.findOne({ userId: params.userId }).lean();
    const tc = profile?.talkingCharacter;
    const hasClosed = Boolean(tc?.closedPath || tc?.closedUrl);
    const hasOpen = Boolean(tc?.openPath || tc?.openUrl);
    if (!tc || !hasClosed || !hasOpen) {
      throw new AppError(
        'Please upload your 3 presenter pose photos (Closed, Half Open, Full Open) in your Profile page first.',
        400,
        'VALIDATION_ERROR',
      );
    }
    resolvedScenesInput = params.scenes.map((sc) =>
      sc.presetCharacterId === 'custom-profile'
        ? {
            ...sc,
            presetCharacterId: undefined,
            imagePath: tc.closedPath || undefined,
            imageUrl: tc.closedUrl || undefined,
            halfImagePath: tc.halfPath || undefined,
            halfImageUrl: tc.halfUrl || undefined,
            talkImagePath: tc.openPath || undefined,
            talkImageUrl: tc.openUrl || undefined,
            circleFrame: true,
            imageLayout: 'mascot',
          }
        : sc,
    );
  }

  const voiceOverride = await resolveWorkspaceVoiceOverride(workspace, 'Reel');
  const effectiveProvider = voiceOverride?.ttsProvider || getAvailableTtsProvider();
  const isPaidVoice =
    effectiveProvider === 'zeotool' ||
    effectiveProvider === 'fish-audio' ||
    effectiveProvider === 'elevenlabs';
  const settings = await getEffectiveAiPlatformSettings();
  const cp = settings.creditPricing;
  const renderCredits = Math.max(
    1,
    (cp.reel2dBase || 1) + (isPaidVoice ? cp.reelPaidVoiceExtra || 0 : 0),
  );
  const renderDebitKey = `posts-reel-render:${params.tenantId}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
  await debitTenantCredits({
    tenantId: params.tenantId,
    userId: params.userId,
    amount: renderCredits,
    action: 'posts_reel_motion_render',
    idempotencyKey: renderDebitKey,
    referenceType: 'Reel',
    description: `Rendered Motion Reel (${effectiveProvider})`,
  });

  try {
    return await renderMotionGraphicsReelAsset({
      voiceoverScript: params.voiceoverScript,
    voiceOverride,
    voiceSpeed: params.voiceSpeed,
    fixedCardDurationSec: params.fixedCardDurationSec,
    stageMode: params.stageMode,
    layoutPreset: params.layoutPreset,
    backdropTheme: params.backdropTheme,
    subtitleOptions: params.subtitleOptions,
    hookOverlay: params.hookOverlay,
    colorLook: params.colorLook,
    colorTuning: params.colorTuning,
    watermark: params.watermark,
    audioMix: params.audioMix,
    scenes: resolvedScenesInput,
    });
  } catch (err) {
    await refundTenantCredits({
      tenantId: params.tenantId,
      userId: params.userId,
      originalIdempotencyKey: renderDebitKey,
      reason: 'Auto-refunded Motion Reel credits after render failure.',
    }).catch(() => undefined);
    throw err;
  }
}

export async function uploadStudioAudioAsset(params: {
  tenantId: string;
  workspaceId?: string;
  dataUrl: string;
}): Promise<{ mediaUrl: string; mediaPath: string }> {
  if (params.workspaceId) {
    if (!mongoose.Types.ObjectId.isValid(params.workspaceId)) {
      throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
    }
    const ws = await WorkspaceConfig.findOne({
      _id: params.workspaceId,
      tenantId: params.tenantId,
    }).select('_id');
    if (!ws) {
      throw new AppError('Workspace not found', 404, 'NOT_FOUND');
    }
  }
  return saveUploadedStudioAudio({ dataUrl: params.dataUrl });
}

export async function uploadStudioMediaAsset(params: {
  tenantId: string;
  workspaceId?: string;
  dataUrl: string;
  postType?: PostType;
}): Promise<{ mediaUrl: string; mediaPath: string }> {
  if (params.workspaceId) {
    if (!mongoose.Types.ObjectId.isValid(params.workspaceId)) {
      throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
    }
    const ws = await WorkspaceConfig.findOne({
      _id: params.workspaceId,
      tenantId: params.tenantId,
    }).select('_id');
    if (!ws) {
      throw new AppError('Workspace not found', 404, 'NOT_FOUND');
    }
  }
  return saveUploadedStudioMedia({
    dataUrl: params.dataUrl,
    postType: params.postType,
  });
}

/**
 * Immediately executes newly queued jobs when the user requests instant publication.
 */
export async function executeInstantPostJobs(jobs: IPostLog[]): Promise<IPostLog[]> {
  const results: IPostLog[] = [];
  const workerId = `api-instant-${crypto.randomBytes(2).toString('hex')}`;

  for (const job of jobs) {
    const jobId = job._id.toString();
    const lockUntil = new Date(Date.now() + 5 * 60 * 1000);
    const claimed = await PostLog.findOneAndUpdate(
      { _id: job._id, status: 'QUEUED' },
      {
        $set: {
          status: 'Processing',
          workerLockOwner: workerId,
          workerLockUntil: lockUntil,
        },
        $inc: { attemptCount: 1 },
      },
      { returnDocument: 'after' },
    );

    if (!claimed) {
      const current = await PostLog.findById(job._id);
      results.push(current || job);
      continue;
    }

    const gotLock = await acquireDistributedLock(`lock:postjob:${jobId}`, workerId, 300);
    if (!gotLock) {
      results.push(claimed);
      continue;
    }

    await executeClaimedPostJob(claimed, workerId);
    const updated = await PostLog.findById(job._id);
    results.push(updated || claimed);
  }

  return results;
}

/**
 * Generates zero-repeat topic & format suggestions from the workspace's live AI Brain
 * and permanent topic history (`PostLog` + `WorkspaceTopicHistory`).
 */
export async function suggestWorkspaceTopics(params: {
  tenantId: string;
  workspaceId?: string;
  days?: number;
  dayOffset?: number;
  count?: number;
  preferredTypes?: PostType[];
  excludeTopics?: string[];
}) {
  const workspace = await resolveTenantWorkspace(params.tenantId, params.workspaceId);
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  return generateZeroRepeatTopics({
    tenantId: params.tenantId,
    workspace,
    days: params.days,
    dayOffset: params.dayOffset,
    count: params.count,
    preferredTypes: params.preferredTypes,
    excludeTopics: params.excludeTopics,
  });
}

/**
 * Updates a `QUEUED` post log before worker execution.
 */
export async function updateQueuedInAppPost(params: {
  tenantId: string;
  postLogId: string;
  postType?: PostType;
  topic?: string;
  caption?: string;
  mediaUrl?: string;
  followUpCommentCount?: number;
  followUpComments?: Array<string | { text?: string }>;
  scheduledTime?: Date;
}): Promise<IPostLog> {
  if (!mongoose.Types.ObjectId.isValid(params.postLogId)) {
    throw new AppError('Invalid postLogId', 400, 'VALIDATION_ERROR');
  }

  const job = await PostLog.findOne({ _id: params.postLogId, tenantId: params.tenantId });
  if (!job) {
    throw new AppError('Post job not found', 404, 'NOT_FOUND');
  }
  if (job.status !== 'QUEUED') {
    throw new AppError(
      `Only QUEUED posts can be edited (current status: ${job.status})`,
      400,
      'VALIDATION_ERROR',
    );
  }

  if (params.postType && params.postType !== job.postType) {
    assertChannelSupportsPostType(job.platform, params.postType);
    job.postType = params.postType;
  }
  if (typeof params.topic === 'string') {
    const cleanTopic = params.topic.trim();
    if (!cleanTopic) {
      throw new AppError('Topic cannot be empty', 400, 'VALIDATION_ERROR');
    }
    job.topic = cleanTopic;
  }
  if (typeof params.caption === 'string') {
    job.generatedContent = params.caption.trim();
  }
  if (typeof params.mediaUrl === 'string') {
    const trimmed = params.mediaUrl.trim();
    if (
      trimmed &&
      !trimmed.startsWith('data:image/') &&
      !resolveManagedMediaLocalPath(undefined, trimmed, { allowTemp: true }) &&
      !isPublicHttpUrlSyntax(trimmed)
    ) {
      throw new AppError('Invalid or unauthorized mediaUrl', 400, 'VALIDATION_ERROR');
    }
    job.mediaUrl = trimmed;
  }
  if (params.scheduledTime) {
    job.scheduledTime = params.scheduledTime;
  }
  if (typeof params.followUpCommentCount === 'number' && Number.isFinite(params.followUpCommentCount)) {
    job.followUpCommentCount =
      params.followUpCommentCount >= FOLLOWUP_COMMENT_MIN
        ? Math.min(FOLLOWUP_COMMENT_MAX, Math.round(params.followUpCommentCount))
        : 0;
  }
  if (Array.isArray(params.followUpComments)) {
    job.followUpComments = normalizeFollowUpCommentsInput(params.followUpComments);
    if (job.followUpComments.length > 0) {
      job.followUpCommentCount = job.followUpComments.length;
    }
  }

  await job.save();
  return job;
}

async function refundQueuedStudioCreditsIfApplicable(
  tenantId: string,
  job: Pick<IPostLog, 'status' | 'userId' | 'studioPayload' | 'postType'>,
): Promise<number> {
  if (job.status !== 'QUEUED' || !job.studioPayload || typeof job.studioPayload !== 'object') {
    return 0;
  }
  const payload = job.studioPayload as { creditDebitKey?: unknown; creditsCharged?: unknown };
  const debitKey = typeof payload.creditDebitKey === 'string' ? payload.creditDebitKey.trim() : '';
  const charged = Number(payload.creditsCharged) || 0;
  if (!debitKey || charged <= 0) return 0;

  const refunded = await refundTenantCredits({
    tenantId,
    userId: job.userId || '',
    originalIdempotencyKey: debitKey,
    reason: `Refunded ${charged} credit(s) after cancelling queued ${job.postType} post before rendering.`,
  }).catch(() => false);
  return refunded ? charged : 0;
}

/**
 * Cancels/removes a `QUEUED` or `Failed` post job scoped to the active tenant,
 * refunding unused credits when cancelling an unrendered QUEUED studio video job.
 */
export async function cancelQueuedInAppPost(params: {
  tenantId: string;
  postLogId: string;
}): Promise<{ refundedCredits: number }> {
  if (!mongoose.Types.ObjectId.isValid(params.postLogId)) {
    throw new AppError('Invalid postLogId', 400, 'VALIDATION_ERROR');
  }

  const job = await PostLog.findOne({ _id: params.postLogId, tenantId: params.tenantId });
  if (!job) {
    throw new AppError('Post job not found', 404, 'NOT_FOUND');
  }
  if (job.status !== 'QUEUED' && job.status !== 'Failed') {
    throw new AppError(
      `Only QUEUED or Failed posts can be removed (current status: ${job.status})`,
      400,
      'VALIDATION_ERROR',
    );
  }

  const refundedCredits = await refundQueuedStudioCreditsIfApplicable(params.tenantId, job);
  await PostLog.deleteOne({ _id: job._id, tenantId: params.tenantId });
  return { refundedCredits };
}

/**
 * Bulk deletes `QUEUED` and/or `Failed` post logs for a tenant, auto-refunding any
 * unrendered `QUEUED` studio video jobs.
 */
export async function bulkDeleteQueuedOrFailedPosts(params: {
  tenantId: string;
  postLogIds?: string[];
  workspaceId?: string;
  statusFilter?: 'QUEUED' | 'Failed' | 'ALL_REMOVABLE';
}): Promise<{ deletedCount: number; refundedCredits: number }> {
  const filter: Record<string, unknown> = { tenantId: params.tenantId };
  const validIds = Array.isArray(params.postLogIds)
    ? params.postLogIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
    : [];

  if (validIds.length > 0) {
    filter._id = { $in: validIds.slice(0, 200) };
    filter.status = { $in: ['QUEUED', 'Failed'] };
  } else {
    if (params.workspaceId?.trim()) {
      filter.workspaceId = params.workspaceId.trim();
    }
    if (params.statusFilter === 'QUEUED') filter.status = 'QUEUED';
    else if (params.statusFilter === 'Failed') filter.status = 'Failed';
    else filter.status = { $in: ['QUEUED', 'Failed'] };
  }

  const targets = await PostLog.find(filter).limit(200);
  if (targets.length === 0) {
    return { deletedCount: 0, refundedCredits: 0 };
  }

  let refundedCredits = 0;
  for (const job of targets) {
    refundedCredits += await refundQueuedStudioCreditsIfApplicable(params.tenantId, job);
  }

  const targetIds = targets.map((t) => t._id);
  const res = await PostLog.deleteMany({ _id: { $in: targetIds }, tenantId: params.tenantId });
  return {
    deletedCount: res.deletedCount || 0,
    refundedCredits,
  };
}

/**
 * Atomically claims the next due `QUEUED` `PostLog` (or stale crashed `Processing` job whose
 * 10-minute lease expired) across concurrent worker instances.
 */
export async function claimNextDuePostJob(
  workerId: string,
  cutoff = new Date(),
  options?: { tenantId?: string },
): Promise<IPostLog | null> {
  const now = new Date();
  const lockUntil = new Date(now.getTime() + 12 * 60 * 1000);

  await PostLog.updateMany(
    {
      ...(options?.tenantId ? { tenantId: options.tenantId } : {}),
      status: 'Processing',
      workerLockUntil: { $lt: now },
      attemptCount: { $gte: 4 },
    },
    {
      $set: {
        status: 'Failed',
        errorLogs: 'Worker interrupted repeatedly while processing. Please retry this post.',
        workerLockOwner: '',
        workerLockUntil: null,
      },
    },
  );

  const query: Record<string, unknown> = {
    $or: [
      {
        status: 'QUEUED',
        scheduledTime: { $lte: cutoff },
        $or: [{ workerLockUntil: null }, { workerLockUntil: { $lt: now } }],
      },
      {
        status: 'Processing',
        workerLockUntil: { $lt: now },
        attemptCount: { $lt: 4 },
      },
    ],
  };
  if (options?.tenantId) {
    query.tenantId = options.tenantId;
  }

  for (let attempts = 0; attempts < 5; attempts += 1) {
    const claimed = await PostLog.findOneAndUpdate(
      query,
      {
        $set: {
          status: 'Processing',
          workerLockOwner: workerId,
          workerLockUntil: lockUntil,
        },
        $inc: { attemptCount: 1 },
      },
      {
        sort: { scheduledTime: 1, createdAt: 1 },
        returnDocument: 'after',
      },
    );

    if (!claimed) {
      return null;
    }

    const jobId = claimed._id.toString();
    const gotRedisLock = await acquireDistributedLock(
      `lock:postjob:${jobId}`,
      workerId,
      720,
    );

    if (gotRedisLock) {
      return claimed;
    }
    // Another worker holds the Redis lock; skip to next queued job
  }

  return null;
}

/**
 * Executes a claimed `PostLog` job inside its distributed lock and updates MongoDB + optional Sheet.
 */
export async function executeClaimedPostJob(
  job: IPostLog,
  workerId: string,
): Promise<'published' | 'failed'> {
  const jobId = job._id.toString();
  const lockKey = `lock:postjob:${jobId}`;
  const jobStartedMs = Date.now();
  let voiceMs = 0;
  let genMs = 0;
  let publishMs = 0;

  try {
    if (!(await isTenantActive(job.tenantId))) {
      job.status = 'Failed';
      job.errorLogs = 'Organization is suspended.';
      job.workerLockOwner = '';
      job.workerLockUntil = null;
      await job.save();
      return 'failed';
    }

    const [channel, workspace] = await Promise.all([
      job.channelId ? SocialChannel.findById(job.channelId) : Promise.resolve(null),
      WorkspaceConfig.findById(job.workspaceId),
    ]);

    if (!channel || channel.status !== 'connected') {
      throw new AppError(
        'Connected SocialChannel not found for queued post',
        400,
        'VALIDATION_ERROR',
      );
    }

    const accessToken = getDecryptedChannelToken(channel);
    if (!accessToken) {
      throw new AppError('SocialChannel access token is missing', 400, 'VALIDATION_ERROR');
    }

    const adapter = getSocialChannelAdapter(channel.platform);
    if (!adapter.supportedPostTypes.has(job.postType)) {
      throw new AppError(
        `Platform "${channel.platform}" does not support "${job.postType}"`,
        400,
        'VALIDATION_ERROR',
      );
    }

    if (job.tenantId) {
      await reservePostQuota(job.tenantId);
    }

    let caption = job.generatedContent?.trim() || '';
    let mediaPath = job.mediaPath || '';
    let mediaUrl = job.mediaUrl || '';
    let mediaUrls: string[] | undefined =
      Array.isArray(job.mediaUrls) && job.mediaUrls.length > 0 ? job.mediaUrls : undefined;
    let usedTextModel = job.usedTextModel || '';
    let usedImageModel = job.usedImageModel || '';
    let usedTtsProvider = job.usedTtsProvider || '';
    let usedTtsVoice = job.usedTtsVoice || '';
    let generationCostUsd = job.generationCostUsd || 0;
    let costIsEstimated = job.costIsEstimated ?? true;

    if (
      !caption ||
      (job.postType !== 'Text' && !mediaPath && !mediaUrl && (!mediaUrls || mediaUrls.length === 0))
    ) {
      const brain = await resolveWorkspaceBrainContent(workspace, {
        tenantId: job.tenantId,
      });
      const voiceStartMs = Date.now();
      const [voiceOverride, longVideoOptions] = await Promise.all([
        resolveWorkspaceVoiceOverride(workspace, job.postType),
        job.postType === 'Long_Video'
          ? resolveUserLongVideoPreferences(job.userId || workspace?.userId)
          : Promise.resolve(undefined),
      ]);
      voiceMs = Date.now() - voiceStartMs;

      const genStartMs = Date.now();
      if (job.studioPayload && (job.postType === 'Reel' || job.postType === 'Long_Video')) {
        const studioRendered = await executeQueuedVideoStudioJob({
          job,
          workspace,
          brainContent: brain.content,
          voiceOverride,
        });
        genMs = Date.now() - genStartMs;
        if (!caption) caption = studioRendered.caption;
        mediaPath = studioRendered.mediaPath;
        mediaUrl = studioRendered.mediaUrl;
        usedImageModel = studioRendered.usedImageModel || usedImageModel;
        usedTtsProvider = studioRendered.usedTtsProvider || usedTtsProvider;
        usedTtsVoice = studioRendered.usedTtsVoice || usedTtsVoice;
        generationCostUsd = studioRendered.generationCostUsd;
        costIsEstimated = studioRendered.costIsEstimated;
      } else {
        let workerDebitKey = '';
        if (
          job.tenantId &&
          job.postType !== 'Text' &&
          !mediaPath &&
          !mediaUrl &&
          (!mediaUrls || mediaUrls.length === 0)
        ) {
          const settings = await getEffectiveAiPlatformSettings();
          const cp = settings.creditPricing;
          const workerCreditsNeeded =
            job.postType === 'Long_Video'
              ? Math.max(1, cp.longVideoBase)
              : job.postType === 'Reel'
                ? Math.max(1, cp.reel2dBase)
                : job.postType === 'Carousel'
                  ? Math.max(1, cp.imageGenerate * 2)
                  : Math.max(1, cp.imageGenerate);
          workerDebitKey = `worker-ai:${jobId}`;
          await debitTenantCredits({
            tenantId: job.tenantId,
            userId: job.userId || workspace?.userId,
            amount: workerCreditsNeeded,
            action: `worker_generate_${job.postType.toLowerCase()}`,
            idempotencyKey: workerDebitKey,
            referenceType: job.postType,
            referenceId: jobId,
            description: `Background AI generation for ${job.postType}: ${job.topic.slice(0, 50)}`,
          });
        }

        let effectiveReelStyle: '2d_animation' | '3d_presenter' = '2d_animation';
        if (job.postType === 'Reel') {
          if (workspace?.reelVisualStyle === '3d_presenter') {
            effectiveReelStyle = '3d_presenter';
          } else if (workspace?.reelVisualStyle === 'mixed') {
            const prevReel = await PostLog.findOne({
              workspaceId: job.workspaceId,
              postType: 'Reel',
              status: { $in: ['Published', 'Scheduled'] },
              _id: { $ne: job._id },
            })
              .sort({ updatedAt: -1 })
              .select('mediaUrl mediaPath')
              .lean();
            const previousWas3d = prevReel
              ? Boolean(
                  (prevReel.mediaUrl && prevReel.mediaUrl.includes('reel-auto3d-')) ||
                    (prevReel.mediaPath && prevReel.mediaPath.includes('reel-auto3d-')),
                )
              : null;
            const { chooseMixedReelVisualStyle } = await import('../content/character3d.service.js');
            effectiveReelStyle = chooseMixedReelVisualStyle({
              topic: job.topic,
              previousWas3d,
              tieBreakerSeed: job.postId || jobId,
            });
          }
        }

        let generated: GeneratedContentOutput;
        try {
          generated = await generateContentForPost({
            postType: job.postType,
            topic: job.topic,
            brainContent: brain.content,
            voiceOverride,
            reelVisualStyle: effectiveReelStyle,
            longVideoOptions,
            followUpCommentCount:
              job.followUpCommentCount && job.followUpCommentCount >= FOLLOWUP_COMMENT_MIN
                ? job.followUpCommentCount
                : 'auto',
          });
        } catch (genErr) {
          if (workerDebitKey && job.tenantId) {
            await refundTenantCredits({
              tenantId: job.tenantId,
              userId: job.userId || workspace?.userId,
              originalIdempotencyKey: workerDebitKey,
              reason: `Auto-refunded background ${job.postType} generation credits after error.`,
            }).catch(() => undefined);
          }
          throw genErr;
        }
        genMs = Date.now() - genStartMs;

        if (!caption) {
          caption = generated.caption;
        }
        if (
          (job.postType === 'Text' || job.postType === 'Image') &&
          (!Array.isArray(job.followUpComments) || job.followUpComments.length === 0) &&
          Array.isArray(generated.followUpComments) &&
          generated.followUpComments.length > 0
        ) {
          job.followUpComments = normalizeFollowUpCommentsInput(generated.followUpComments);
        }
        if (!mediaPath && !mediaUrl && (!mediaUrls || mediaUrls.length === 0)) {
          mediaPath = generated.mediaPath;
          mediaUrl = generated.mediaUrl;
          mediaUrls = generated.mediaUrls;
        }
        usedTextModel = generated.usedTextModel || usedTextModel;
        usedImageModel = generated.usedImageModel || usedImageModel;
        usedTtsProvider = generated.usedTtsProvider || usedTtsProvider;
        usedTtsVoice = generated.usedTtsVoice || usedTtsVoice;
        generationCostUsd = generated.generationCostUsd ?? generationCostUsd;
        costIsEstimated = generated.costIsEstimated ?? costIsEstimated;
      }
    }

    const publishStartMs = Date.now();
    const published = await adapter.publishPost(
      {
        id: channel._id.toString(),
        platform: channel.platform,
        externalAccountId: channel.externalAccountId,
        displayName: channel.displayName,
      },
      accessToken,
      {
        postType: job.postType,
        topic: job.topic,
        caption,
        mediaPath,
        mediaUrl,
        mediaUrls,
        scheduledTime: job.scheduledTime,
      },
    );
    publishMs = Date.now() - publishStartMs;

    job.generatedContent = caption;
    job.mediaPath = mediaPath;
    job.mediaUrl = mediaUrl;
    if (mediaUrls && mediaUrls.length > 0) {
      job.mediaUrls = mediaUrls;
    }
    job.fbPostId = published.remotePostId;
    job.status = published.finalStatus;
    if (published.finalStatus === 'Published') {
      job.publishedAt = new Date();
    }
    job.errorLogs = '';
    job.workerLockOwner = '';
    job.workerLockUntil = null;
    job.usedTextModel = usedTextModel;
    job.usedImageModel = usedImageModel;
    job.usedTtsProvider = usedTtsProvider;
    job.usedTtsVoice = usedTtsVoice;
    job.generationCostUsd = generationCostUsd;
    job.costIsEstimated = costIsEstimated;
    await job.save();

    if (
      published.finalStatus === 'Published' &&
      published.remotePostId &&
      (job.postType === 'Text' || job.postType === 'Image') &&
      Array.isArray(job.followUpComments) &&
      job.followUpComments.length > 0
    ) {
      await publishPendingFollowUpCommentsForJob(job, channel, adapter, accessToken);
    }

    if (workspace?.googleSheetId && job.sheetRowIndex > 0) {
      await updateSheetRow(workspace.googleSheetId, job.sheetRowIndex, {
        status: published.finalStatus,
        generatedCaption: caption,
        mediaUrl,
        fbPostId: `${channel.platform}:${published.remotePostId}`,
      });
    }

    console.log(
      `[worker:${workerId}] Job ${job.postId} (${job.postType}) -> ${published.finalStatus} in ${Date.now() - jobStartedMs}ms (voice=${voiceMs}ms, gen=${genMs}ms, publish=${publishMs}ms)`,
    );
    return 'published';
  } catch (err) {
    if (job.channelId) {
      await markChannelTokenExpiredIfAuthError(job.channelId, err);
    }
    const studioCreditKey = (job.studioPayload as { creditDebitKey?: string } | null)?.creditDebitKey;
    if (studioCreditKey && job.tenantId) {
      await refundTenantCredits({
        tenantId: job.tenantId,
        userId: job.userId,
        originalIdempotencyKey: studioCreditKey,
        reason: `Auto-refunded credits after background ${job.postType} render failure.`,
      }).catch(() => undefined);
    }
    const rawErr = err instanceof Error ? err.message : String(err);
    const workspace = await WorkspaceConfig.findById(job.workspaceId).catch(() => null);
    const effectiveTz = await resolveWorkspaceEffectiveTimeZone(workspace);
    await PostLog.findByIdAndUpdate(jobId, {
      $set: {
        status: 'Failed',
        errorLogs: annotateMetaTokenExpiryError(rawErr, effectiveTz),
        workerLockOwner: '',
        workerLockUntil: null,
      },
    });
    console.warn(
      `[worker:${workerId}] Job ${job.postId} (${job.postType}) failed in ${Date.now() - jobStartedMs}ms: ${rawErr}`,
    );
    return 'failed';
  } finally {
    await releaseDistributedLock(lockKey, workerId);
  }
}

/**
 * Drains up to `maxBatch` due `QUEUED` jobs for a worker instance with bounded concurrency
 * (`2` concurrent slots) so fast Text/Image posts are not blocked behind heavy Video/Reel jobs.
 */
export async function drainDuePostJobs(
  workerId: string,
  maxBatch = 25,
  cutoff = new Date(),
  options?: { tenantId?: string },
): Promise<WorkerDrainSummary> {
  const summary: WorkerDrainSummary = {
    workerId,
    claimed: 0,
    published: 0,
    failed: 0,
    jobIds: [],
  };

  let remainingBudget = maxBatch;
  const concurrency = Math.min(2, maxBatch);

  async function runWorkerSlot(): Promise<void> {
    while (remainingBudget > 0) {
      remainingBudget -= 1;
      const job = await claimNextDuePostJob(workerId, cutoff, options);
      if (!job) {
        return;
      }
      summary.claimed += 1;
      summary.jobIds.push(job._id.toString());
      const outcome = await executeClaimedPostJob(job, workerId);
      if (outcome === 'published') {
        summary.published += 1;
      } else {
        summary.failed += 1;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => runWorkerSlot()));
  return summary;
}

export async function processQueuedStoriesForWorkspace(
  workspace: IWorkspaceConfig,
  googleSheetId: string,
): Promise<number> {
  if (!(await isTenantActive(workspace.tenantId))) {
    return 0;
  }

  const workspaceId = workspace._id.toString();
  const lockOwner = `story-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const gotLock = await acquireDistributedLock(
    `lock:stories:${workspaceId}`,
    lockOwner,
    60,
  );
  if (!gotLock) {
    return 0;
  }

  try {
    const dueStories = await PostLog.find({
      workspaceId,
      postType: 'Story',
      status: 'Scheduled',
      fbPostId: 'story_queue',
      scheduledTime: { $lte: new Date(Date.now() + 2 * 60 * 1000) },
    });

    if (dueStories.length === 0) {
      return 0;
    }

    const channels = await resolveWorkspaceChannelsForSync(workspace);
    const channelById = new Map(channels.map((c) => [c._id.toString(), c]));
    const fallbackFb = channels.find((c) => c.platform === 'facebook');

    let publishedCount = 0;
    for (const story of dueStories) {
      const channel =
        (story.channelId ? channelById.get(story.channelId) : undefined) || fallbackFb;
      if (!channel) continue;

      const accessToken = getDecryptedChannelToken(channel);
      if (!accessToken) continue;

      try {
        const adapter = getSocialChannelAdapter(channel.platform);
        const result = await adapter.publishStoryLive(
          {
            id: channel._id.toString(),
            platform: channel.platform,
            externalAccountId: channel.externalAccountId,
            displayName: channel.displayName,
          },
          accessToken,
          story.mediaPath,
          story.mediaUrl || (story.mediaPath.startsWith('http') ? story.mediaPath : ''),
        );
        story.status = 'Published';
        story.publishedAt = new Date();
        story.fbPostId = result.remotePostId;
        await story.save();

        if (googleSheetId && story.sheetRowIndex) {
          await updateSheetRow(googleSheetId, story.sheetRowIndex, {
            status: 'Published',
            fbPostId: result.remotePostId,
          });
        }
        publishedCount += 1;
      } catch (err) {
        await markChannelTokenExpiredIfAuthError(channel._id.toString(), err);
        const effectiveTz = await resolveWorkspaceEffectiveTimeZone(workspace);
        story.status = 'Failed';
        story.errorLogs = annotateMetaTokenExpiryError(
          err instanceof Error ? err.message : String(err),
          effectiveTz,
        );
        await story.save();
      }
    }

    return publishedCount;
  } finally {
    await releaseDistributedLock(`lock:stories:${workspaceId}`, lockOwner);
  }
}

/**
 * Scans upcoming `Pending` rows in the workspace's Google Sheet under a distributed workspace lock,
 * generates content/media, publishes via each connected `SocialChannelAdapter`, and syncs statuses back.
 */
export async function syncWorkspacePosts(
  workspace: IWorkspaceConfig,
  options: { channelId?: string; requireAutoPost?: boolean } = {},
): Promise<SyncSummary> {
  if (!(await isTenantActive(workspace.tenantId))) {
    throw new AppError(
      `[${workspace.name}] Organization is suspended.`,
      403,
      'FORBIDDEN',
    );
  }

  const workspaceId = workspace._id.toString();
  const lockOwner = `sync-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const gotSyncLock = await acquireDistributedLock(
    `lock:ws:sync:${workspaceId}`,
    lockOwner,
    120,
  );
  if (!gotSyncLock) {
    throw new AppError(
      `[${workspace.name}] Sync is already in progress on another worker.`,
      409,
      'CONFLICT',
    );
  }

  try {
    const googleSheetId =
      workspace.googleSheetId?.trim() ||
      process.env.DEFAULT_GOOGLE_SHEET_ID?.trim() ||
      '';
    const hasConfiguredBrain = hasConfiguredWorkspaceAiBrain(workspace);

    if (!googleSheetId || !hasConfiguredBrain) {
      throw new AppError(
        `[${workspace.name}] Google Sheet ID and an AI Brain (In-App or Google Doc) must be configured before syncing.`,
        400,
        'VALIDATION_ERROR',
      );
    }

    const targetChannels = await resolveWorkspaceChannelsForSync(workspace, options);
    const validChannels = targetChannels.filter((c) => Boolean(getDecryptedChannelToken(c)));
    if (validChannels.length === 0) {
      throw new AppError(
        `[${workspace.name}] No connected SocialChannel with a valid access token is enabled for syncing.`,
        400,
        'VALIDATION_ERROR',
      );
    }

    const workspaceTimeZone = await resolveWorkspaceEffectiveTimeZone(workspace);
    const storiesPublished = await processQueuedStoriesForWorkspace(
      workspace,
      googleSheetId,
    );

    const pendingRows = await getUpcomingPendingRows(
      googleSheetId,
      24,
      new Date(),
      workspaceTimeZone,
    );
    const summary: SyncSummary = {
      processed: 0,
      scheduledOrPublished: 0,
      failed: 0,
      storiesPublished,
      details: [],
    };

    if (pendingRows.length === 0) {
      return summary;
    }

    const brain = await resolveWorkspaceBrainContent(workspace, {
      tenantId: workspace.tenantId,
    });

    for (const row of pendingRows) {
      const postId = row.postId || `ROW-${row.rowIndex}`;
      const scheduledTime = row.scheduledTime || new Date();

      const supportedChannels = validChannels.filter((ch) =>
        getSocialChannelAdapter(ch.platform).supportedPostTypes.has(row.postType),
      );

      if (supportedChannels.length === 0) {
        summary.processed += 1;
        summary.failed += 1;
        summary.details.push({
          postId,
          status: 'Failed',
          error: `None of the connected channels support post type "${row.postType}".`,
        });
        await updateSheetRow(googleSheetId, row.rowIndex, { status: 'Failed' });
        continue;
      }

      await updateSheetRow(googleSheetId, row.rowIndex, { status: 'Processing' });

      let generated: GeneratedContentOutput | null = null;
      const remoteIds: string[] = [];
      let rowAllSucceeded = true;

      for (const channel of supportedChannels) {
        summary.processed += 1;
        const channelId = channel._id.toString();
        const accessToken = getDecryptedChannelToken(channel);
        const adapter = getSocialChannelAdapter(channel.platform);

        await PostLog.findOneAndUpdate(
          { workspaceId, channelId, postId },
          {
            $set: {
              tenantId: workspace.tenantId || '',
              userId: workspace.userId,
              platform: channel.platform,
              fbPageId: channel.externalAccountId,
              sheetRowIndex: row.rowIndex,
              postType: row.postType,
              topic: row.postTopic,
              scheduledTime,
              status: 'Processing',
              errorLogs: '',
            },
            $setOnInsert: { workspaceId, channelId, postId },
          },
          { returnDocument: 'after', upsert: true },
        );

        try {
          if (workspace.tenantId) {
            await reservePostQuota(workspace.tenantId);
          }

          if (!generated) {
            const [voiceOverride, longVideoOptions] = await Promise.all([
              resolveWorkspaceVoiceOverride(workspace, row.postType),
              row.postType === 'Long_Video'
                ? resolveUserLongVideoPreferences(workspace.userId)
                : Promise.resolve(undefined),
            ]);
            generated = await generateContentForPost({
              postType: row.postType,
              topic: row.postTopic,
              brainContent: brain.content,
              voiceOverride,
              longVideoOptions,
            });
          }

          const published = await adapter.publishPost(
            {
              id: channelId,
              platform: channel.platform,
              externalAccountId: channel.externalAccountId,
              displayName: channel.displayName,
            },
            accessToken,
            {
              postType: row.postType,
              topic: row.postTopic,
              caption: generated.caption,
              mediaPath: generated.mediaPath,
              mediaUrl: generated.mediaUrl,
              mediaUrls: generated.mediaUrls,
              scheduledTime,
            },
          );

          const nowPublishedAt = published.finalStatus === 'Published' ? new Date() : undefined;
          await PostLog.findOneAndUpdate(
            { workspaceId, channelId, postId },
            {
              $set: {
                generatedContent: generated.caption,
                mediaPath: generated.mediaPath || generated.mediaUrl,
                mediaUrl: generated.mediaUrl,
                fbPostId: published.remotePostId,
                status: published.finalStatus,
                ...(nowPublishedAt ? { publishedAt: nowPublishedAt } : {}),
                errorLogs: '',
                usedTextModel: generated.usedTextModel || '',
                usedImageModel: generated.usedImageModel || '',
                usedTtsProvider: generated.usedTtsProvider || '',
                usedTtsVoice: generated.usedTtsVoice || '',
                generationCostUsd: generated.generationCostUsd ?? 0,
                costIsEstimated: generated.costIsEstimated !== false,
              },
            },
          );

          remoteIds.push(`${channel.platform}:${published.remotePostId}`);
          summary.scheduledOrPublished += 1;
          summary.details.push({
            postId,
            channelId,
            platform: channel.platform,
            status: published.finalStatus,
            fbPostId: published.remotePostId,
          });
        } catch (err) {
          rowAllSucceeded = false;
          await markChannelTokenExpiredIfAuthError(channelId, err);
          const rawErr = err instanceof Error ? err.message : String(err);
          const errorMessage = annotateMetaTokenExpiryError(rawErr, workspaceTimeZone);

          await PostLog.findOneAndUpdate(
            { workspaceId, channelId, postId },
            {
              $set: {
                status: 'Failed',
                errorLogs: errorMessage,
              },
            },
          );

          summary.failed += 1;
          summary.details.push({
            postId,
            channelId,
            platform: channel.platform,
            status: 'Failed',
            error: errorMessage,
          });
        }
      }

      await updateSheetRow(googleSheetId, row.rowIndex, {
        status: rowAllSucceeded && remoteIds.length > 0 ? 'Published' : 'Failed',
        ...(generated
          ? { generatedCaption: generated.caption, mediaUrl: generated.mediaUrl }
          : {}),
        ...(remoteIds.length > 0 ? { fbPostId: remoteIds.join(', ') } : {}),
      });
    }

    return summary;
  } finally {
    await releaseDistributedLock(`lock:ws:sync:${workspaceId}`, lockOwner);
  }
}

export async function triggerManualPostSync(params: {
  tenantId: string;
  workspaceId?: string;
  channelId?: string;
  syncAll?: boolean;
}): Promise<SyncSummary> {
  if (params.syncAll) {
    const workspaces = await WorkspaceConfig.find({
      tenantId: params.tenantId,
    }).sort({ createdAt: 1 });

    const combined: SyncSummary = {
      processed: 0,
      scheduledOrPublished: 0,
      failed: 0,
      storiesPublished: 0,
      details: [],
    };

    let syncedAny = false;
    for (const ws of workspaces) {
      const enabledChannels = await resolveWorkspaceChannelsForSync(ws, {
        requireAutoPost: true,
      });
      if (enabledChannels.length === 0) continue;
      syncedAny = true;

      const result = await syncWorkspacePosts(ws, { requireAutoPost: true });
      combined.processed += result.processed;
      combined.scheduledOrPublished += result.scheduledOrPublished;
      combined.failed += result.failed;
      combined.storiesPublished += result.storiesPublished;
      combined.details.push(...result.details);
    }

    if (!syncedAny) {
      throw new AppError(
        'No channels have Auto-Post enabled. Enable Auto-Post on at least one SocialChannel.',
        400,
        'VALIDATION_ERROR',
      );
    }

    return combined;
  }

  const workspace = await resolveTenantWorkspace(params.tenantId, params.workspaceId);
  if (!workspace) {
    throw new AppError(
      'Workspace is not configured yet. Save Google and SocialChannel settings first.',
      400,
      'VALIDATION_ERROR',
    );
  }

  return syncWorkspacePosts(workspace, { channelId: params.channelId });
}

function attachChannelNames<
  T extends { channelId?: string; fbPageId?: string },
>(
  logs: T[],
  channels: Array<{ _id: unknown; displayName?: string; externalAccountId?: string }>,
): Array<T & { channelName?: string }> {
  const byId = new Map<string, string>();
  const byExternalAccountId = new Map<string, string>();

  for (const ch of channels) {
    const label = ch.displayName?.trim() || ch.externalAccountId?.trim() || '';
    if (!label) continue;
    byId.set(String(ch._id), label);
    if (ch.externalAccountId?.trim()) {
      byExternalAccountId.set(ch.externalAccountId.trim(), label);
    }
  }

  return logs.map((log) => ({
    ...log,
    channelName:
      (log.channelId ? byId.get(log.channelId) : undefined) ||
      (log.fbPageId ? byExternalAccountId.get(log.fbPageId) : undefined) ||
      log.fbPageId ||
      undefined,
  }));
}

const VALID_LOG_POST_TYPES = new Set<PostType>([
  'Text',
  'Image',
  'Carousel',
  'Reel',
  'Story',
  'Long_Video',
]);

const EFFECTIVE_PUBLISHED_AT_EXPR: Record<string, unknown> = {
  $ifNull: [
    '$publishedAt',
    {
      $cond: [
        { $ne: ['$mediaPurgedAt', null] },
        '$scheduledTime',
        { $ifNull: ['$updatedAt', '$scheduledTime'] },
      ],
    },
  ],
};

function buildPublishedDateExprCondition(range: { start?: Date; end?: Date }): Record<string, unknown> {
  const parts: Array<Record<string, unknown>> = [];
  if (range.start) {
    parts.push({ $gte: [EFFECTIVE_PUBLISHED_AT_EXPR, range.start] });
  }
  if (range.end) {
    parts.push({ $lt: [EFFECTIVE_PUBLISHED_AT_EXPR, range.end] });
  }
  return { $expr: parts.length === 1 ? parts[0] : { $and: parts } };
}

export interface ListPostLogsOptions {
  workspaceId?: string;
  channelId?: string;
  status?: string;
  postType?: string;
  datePreset?: string;
  date?: string;
  dateFrom?: string;
  dateTo?: string;
  timeZone?: string;
  search?: string;
  sort?: 'latest' | 'upcoming';
  page?: number;
  limit?: number;
}

export async function listPostLogs(
  tenantId: string,
  options: ListPostLogsOptions = {},
) {
  const baseFilter: Record<string, unknown> = { tenantId };
  const channelFilter: Record<string, unknown> = { tenantId };
  if (options.workspaceId?.trim()) {
    const wsId = options.workspaceId.trim();
    baseFilter.workspaceId = wsId;
    channelFilter.workspaceId = wsId;
  }
  if (options.channelId?.trim()) {
    const chIds = options.channelId
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (chIds.length === 1) {
      baseFilter.channelId = chIds[0];
    } else if (chIds.length > 1) {
      baseFilter.channelId = { $in: chIds };
    }
  }

  const cleanPostType = options.postType?.trim();
  if (cleanPostType && cleanPostType !== 'ALL' && VALID_LOG_POST_TYPES.has(cleanPostType as PostType)) {
    baseFilter.postType = cleanPostType;
  }

  const dateRange = resolveZonedDateRange({
    preset: options.datePreset,
    date: options.date,
    dateFrom: options.dateFrom,
    dateTo: options.dateTo,
    timeZone: options.timeZone,
  });

  const scheduledDateCond: Record<string, Date> = {};
  if (dateRange?.start) scheduledDateCond.$gte = dateRange.start;
  if (dateRange?.end) scheduledDateCond.$lt = dateRange.end;

  const hasDateRange = Boolean(dateRange && (dateRange.start || dateRange.end));
  const facetFilter: Record<string, unknown> = { ...baseFilter };
  if (hasDateRange && dateRange) {
    facetFilter.$or = [
      { status: { $ne: 'Published' }, scheduledTime: scheduledDateCond },
      { status: 'Published', ...buildPublishedDateExprCondition(dateRange) },
    ];
  }

  const andClauses: Array<Record<string, unknown>> = [baseFilter];
  const cleanStatus = options.status?.trim();
  if (cleanStatus && cleanStatus !== 'ALL') {
    andClauses.push({ status: cleanStatus });
  }
  if (hasDateRange && dateRange) {
    if (cleanStatus === 'Published') {
      andClauses.push(buildPublishedDateExprCondition(dateRange));
    } else if (cleanStatus && cleanStatus !== 'ALL') {
      andClauses.push({ scheduledTime: scheduledDateCond });
    } else {
      andClauses.push({
        $or: [
          { status: { $ne: 'Published' }, scheduledTime: scheduledDateCond },
          { status: 'Published', ...buildPublishedDateExprCondition(dateRange) },
        ],
      });
    }
  }

  const cleanSearch = options.search?.trim();
  if (cleanSearch) {
    const escaped = cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    andClauses.push({
      $or: [
        { topic: { $regex: escaped, $options: 'i' } },
        { postType: { $regex: escaped, $options: 'i' } },
        { platform: { $regex: escaped, $options: 'i' } },
        { postId: { $regex: escaped, $options: 'i' } },
        { fbPostId: { $regex: escaped, $options: 'i' } },
      ],
    });
  }

  const queryFilter: Record<string, unknown> =
    andClauses.length === 1 ? andClauses[0] : { $and: andClauses };

  const safePage = Math.max(1, Math.round(options.page || 1));
  const safeLimit = Math.min(100, Math.max(1, Math.round(options.limit || 20)));
  const sortObj: Record<string, 1 | -1> =
    options.sort === 'upcoming'
      ? { scheduledTime: 1, createdAt: -1 }
      : { scheduledTime: -1, createdAt: -1 };

  const [logs, channels, totalCount, statusFacets] = await Promise.all([
    PostLog.find(queryFilter)
      .sort(sortObj)
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .lean(),
    SocialChannel.find(channelFilter)
      .select('displayName externalAccountId')
      .lean(),
    PostLog.countDocuments(queryFilter),
    PostLog.aggregate<{ _id: string; count: number }>([
      { $match: facetFilter },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
  ]);

  const counts = {
    all: 0,
    QUEUED: 0,
    Scheduled: 0,
    Published: 0,
    Failed: 0,
    Processing: 0,
  };
  for (const row of statusFacets) {
    counts.all += row.count;
    if (row._id === 'QUEUED') counts.QUEUED = row.count;
    else if (row._id === 'Scheduled') counts.Scheduled = row.count;
    else if (row._id === 'Published') counts.Published = row.count;
    else if (row._id === 'Failed') counts.Failed = row.count;
    else if (row._id === 'Processing') counts.Processing = row.count;
  }

  return {
    logs: attachChannelNames(logs, channels),
    counts,
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / safeLimit)),
    },
  };
}

export interface FormatCountBucket {
  total: number;
  Reel: number;
  Long_Video: number;
  Carousel: number;
  Image: number;
  Text: number;
  Story: number;
}

function createEmptyFormatBucket(): FormatCountBucket {
  return {
    total: 0,
    Reel: 0,
    Long_Video: 0,
    Carousel: 0,
    Image: 0,
    Text: 0,
    Story: 0,
  };
}

function hydrateFormatBucket(rows: Array<{ _id: string; count: number }> | undefined): FormatCountBucket {
  const bucket = createEmptyFormatBucket();
  for (const row of rows || []) {
    bucket.total += row.count;
    if (
      row._id === 'Reel' ||
      row._id === 'Long_Video' ||
      row._id === 'Carousel' ||
      row._id === 'Image' ||
      row._id === 'Text' ||
      row._id === 'Story'
    ) {
      bucket[row._id] = row.count;
    }
  }
  return bucket;
}

function resolveDashboardPeriodBounds(timeZone?: string): {
  monthStart: Date;
  todayStart: Date;
  yesterdayStart: Date;
} {
  const safeZone = normalizeTimeZone(timeZone, 'UTC');
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = fmt.formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value || String(now.getUTCFullYear());
  const month = parts.find((p) => p.type === 'month')?.value || String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = parts.find((p) => p.type === 'day')?.value || String(now.getUTCDate()).padStart(2, '0');

  const todayDateStr = `${year}-${month}-${day}`;
  const monthDateStr = `${year}-${month}-01`;
  const todayStart = parseZonedDateTime(todayDateStr, '00:00', safeZone) || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monthStart = parseZonedDateTime(monthDateStr, '00:00', safeZone) || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

  // Compute yesterday's calendar date cleanly in the same timezone
  const yRef = new Date(todayStart.getTime() - 12 * 60 * 60 * 1000);
  const yParts = fmt.formatToParts(yRef);
  const yYear = yParts.find((p) => p.type === 'year')?.value || year;
  const yMonth = yParts.find((p) => p.type === 'month')?.value || month;
  const yDay = yParts.find((p) => p.type === 'day')?.value || day;
  const yesterdayStart =
    parseZonedDateTime(`${yYear}-${yMonth}-${yDay}`, '00:00', safeZone) ||
    new Date(todayStart.getTime() - 24 * 60 * 60 * 1000);

  return { monthStart, todayStart, yesterdayStart };
}

/**
 * Aggregates post delivery, queue, channel, workspace, and auto-reply metrics for `/dashboard`.
 */
export async function getDashboardMetrics(params: {
  tenantId: string;
  workspaceId?: string;
  timeZone?: string;
}) {
  const postFilter: Record<string, unknown> = { tenantId: params.tenantId };
  const interactionFilter: Record<string, unknown> = { tenantId: params.tenantId };
  const channelFilter: Record<string, unknown> = { tenantId: params.tenantId };
  if (params.workspaceId?.trim()) {
    const wsId = params.workspaceId.trim();
    postFilter.workspaceId = wsId;
    interactionFilter.workspaceId = wsId;
    channelFilter.workspaceId = wsId;
  }

  const { monthStart, todayStart, yesterdayStart } = resolveDashboardPeriodBounds(
    params.timeZone,
  );
  const earliestBound = new Date(
    Math.min(monthStart.getTime(), yesterdayStart.getTime()),
  );
  const safeZone = normalizeTimeZone(params.timeZone, 'UTC');
  const dayWindows = buildLast7DayWindows(safeZone);
  const sevenDayStart = dayWindows[0].start;
  const sevenDayEnd = dayWindows[dayWindows.length - 1].end;

  const [
    statusGroups,
    publishedFormatFacets,
    sevenDayRows,
    interactionGroups,
    channels,
    workspacesCount,
    recentPosts,
    upcomingPosts,
  ] = await Promise.all([
    PostLog.aggregate<{ _id: string; count: number }>([
      { $match: postFilter },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
    PostLog.aggregate<{
      thisMonth: Array<{ _id: string; count: number }>;
      today: Array<{ _id: string; count: number }>;
      yesterday: Array<{ _id: string; count: number }>;
    }>([
      {
        $match: {
          ...postFilter,
          status: 'Published',
        },
      },
      {
        $addFields: {
          effectivePublishedAt: EFFECTIVE_PUBLISHED_AT_EXPR,
        },
      },
      {
        $match: {
          effectivePublishedAt: { $gte: earliestBound },
        },
      },
      {
        $facet: {
          thisMonth: [
            { $match: { effectivePublishedAt: { $gte: monthStart } } },
            { $group: { _id: '$postType', count: { $sum: 1 } } },
          ],
          today: [
            { $match: { effectivePublishedAt: { $gte: todayStart } } },
            { $group: { _id: '$postType', count: { $sum: 1 } } },
          ],
          yesterday: [
            {
              $match: {
                effectivePublishedAt: { $gte: yesterdayStart, $lt: todayStart },
              },
            },
            { $group: { _id: '$postType', count: { $sum: 1 } } },
          ],
        },
      },
    ]),
    PostLog.find({
      ...postFilter,
      $or: [
        { scheduledTime: { $gte: sevenDayStart, $lt: sevenDayEnd } },
        { status: 'Published', publishedAt: { $gte: sevenDayStart, $lt: sevenDayEnd } },
        { status: 'Published', publishedAt: null, updatedAt: { $gte: sevenDayStart } },
      ],
    })
      .select('status scheduledTime publishedAt mediaPurgedAt updatedAt')
      .lean(),
    InteractionLog.aggregate<{ _id: string; count: number }>([
      { $match: interactionFilter },
      { $group: { _id: '$type', count: { $sum: 1 } } },
    ]),
    SocialChannel.find(channelFilter)
      .select('platform status displayName externalAccountId')
      .lean(),
    WorkspaceConfig.countDocuments({ tenantId: params.tenantId }),
    PostLog.find(postFilter)
      .sort({ updatedAt: -1, createdAt: -1 })
      .limit(8)
      .lean(),
    PostLog.find({
      ...postFilter,
      status: { $in: ['QUEUED', 'Scheduled', 'Processing'] },
    })
      .sort({ scheduledTime: 1 })
      .limit(5)
      .lean(),
  ]);

  const totalSets = dayWindows.map(() => new Set<string>());
  const publishedSets = dayWindows.map(() => new Set<string>());
  for (const row of sevenDayRows) {
    const id = String(row._id);
    const schedMs = row.scheduledTime ? new Date(row.scheduledTime).getTime() : NaN;
    if (Number.isFinite(schedMs)) {
      for (let i = 0; i < dayWindows.length; i += 1) {
        if (schedMs >= dayWindows[i].start.getTime() && schedMs < dayWindows[i].end.getTime()) {
          totalSets[i].add(id);
          break;
        }
      }
    }
    if (row.status === 'Published') {
      const effDate =
        row.publishedAt ??
        (row.mediaPurgedAt ? row.scheduledTime : row.updatedAt ?? row.scheduledTime);
      const effMs = effDate ? new Date(effDate).getTime() : NaN;
      if (Number.isFinite(effMs)) {
        for (let i = 0; i < dayWindows.length; i += 1) {
          if (effMs >= dayWindows[i].start.getTime() && effMs < dayWindows[i].end.getTime()) {
            publishedSets[i].add(id);
            totalSets[i].add(id);
            break;
          }
        }
      }
    }
  }

  const last7DaysSeries = dayWindows.map((win, idx) => ({
    dateKey: win.dateKey,
    label: win.label,
    total: totalSets[idx].size,
    published: publishedSets[idx].size,
  }));

  const facetRow = publishedFormatFacets[0];
  const publishedByFormat = {
    thisMonth: hydrateFormatBucket(facetRow?.thisMonth),
    today: hydrateFormatBucket(facetRow?.today),
    yesterday: hydrateFormatBucket(facetRow?.yesterday),
  };

  const counts = {
    total: 0,
    queued: 0,
    processing: 0,
    scheduled: 0,
    published: 0,
    failed: 0,
  };

  for (const row of statusGroups) {
    counts.total += row.count;
    if (row._id === 'QUEUED') counts.queued = row.count;
    else if (row._id === 'Processing') counts.processing = row.count;
    else if (row._id === 'Scheduled') counts.scheduled = row.count;
    else if (row._id === 'Published') counts.published = row.count;
    else if (row._id === 'Failed') counts.failed = row.count;
  }

  const terminalCount = counts.published + counts.failed;
  const successRatePercent =
    terminalCount > 0 ? Math.round((counts.published / terminalCount) * 100) : 100;

  let comments = 0;
  let messages = 0;
  for (const row of interactionGroups) {
    if (row._id === 'comment') comments = row.count;
    else if (row._id === 'message') messages = row.count;
  }

  const byPlatform: Record<string, number> = {};
  let connectedChannels = 0;
  let tokenExpiredChannels = 0;
  for (const ch of channels) {
    byPlatform[ch.platform] = (byPlatform[ch.platform] || 0) + 1;
    if (ch.status === 'connected') connectedChannels += 1;
    if (ch.status === 'token_expired') tokenExpiredChannels += 1;
  }

  return {
    counts,
    publishedByFormat,
    last7DaysSeries,
    successRatePercent,
    interactions: {
      total: comments + messages,
      comments,
      messages,
    },
    channels: {
      total: channels.length,
      connected: connectedChannels,
      tokenExpired: tokenExpiredChannels,
      byPlatform,
    },
    workspacesCount,
    recentPosts: attachChannelNames(recentPosts, channels),
    upcomingPosts: attachChannelNames(upcomingPosts, channels),
  };
}

function getFollowUpCommentDelayMs(): number {
  const envVal = process.env.FOLLOWUP_COMMENT_DELAY_MS;
  if (envVal !== undefined) {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return process.env.NODE_ENV === 'test' ? 0 : 2200;
}

/**
 * Publishes pending or previously failed follow-up thread comments sequentially (`1 -> N`)
 * under an already-live `Published` Text or Image post without failing the main post itself.
 */
async function publishPendingFollowUpCommentsForJob(
  job: IPostLog,
  channel: ISocialChannel,
  adapter: SocialChannelAdapter,
  accessToken: string,
): Promise<void> {
  if (!job.fbPostId || !Array.isArray(job.followUpComments) || job.followUpComments.length === 0) {
    return;
  }

  const delayMs = getFollowUpCommentDelayMs();
  let targetId = job.fbPostId;

  // On X (Twitter), self-replies form a chained thread from the most recent posted reply ID.
  if (channel.platform === 'x') {
    for (let i = job.followUpComments.length - 1; i >= 0; i -= 1) {
      if (job.followUpComments[i].status === 'posted' && job.followUpComments[i].remoteCommentId) {
        targetId = job.followUpComments[i].remoteCommentId!;
        break;
      }
    }
  }

  const channelTarget = {
    id: channel._id.toString(),
    platform: channel.platform,
    externalAccountId: channel.externalAccountId,
    displayName: channel.displayName,
  };

  for (let i = 0; i < job.followUpComments.length; i += 1) {
    const item = job.followUpComments[i];
    if (!item || item.status === 'posted' || item.status === 'skipped') {
      continue;
    }

    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    try {
      const res = await adapter.commentOnPost(channelTarget, accessToken, targetId, item.text);
      if (res.skipped) {
        item.status = 'skipped';
        item.error = res.reason || 'Comments not supported on this platform';
      } else {
        item.status = 'posted';
        item.remoteCommentId = res.remoteCommentId || '';
        item.error = '';
        item.postedAt = new Date();
        if (channel.platform === 'x' && res.remoteCommentId) {
          targetId = res.remoteCommentId;
        }
      }
    } catch (err) {
      item.status = 'failed';
      item.error = err instanceof Error ? err.message : String(err);
    }
  }

  job.markModified('followUpComments');
  await job.save();
}

/**
 * Retries any `pending` or `failed` follow-up comments on an already-published Text/Image PostLog.
 */
export async function retryPostFollowUpComments(params: {
  tenantId: string;
  postLogId: string;
}): Promise<IPostLog> {
  if (!mongoose.Types.ObjectId.isValid(params.postLogId)) {
    throw new AppError('Invalid postLogId', 400, 'VALIDATION_ERROR');
  }

  const job = await PostLog.findOne({ _id: params.postLogId, tenantId: params.tenantId });
  if (!job) {
    throw new AppError('Post job not found', 404, 'NOT_FOUND');
  }
  if (job.status !== 'Published' || !job.fbPostId) {
    throw new AppError(
      'Follow-up comments can only be retried after the main post is Published',
      400,
      'VALIDATION_ERROR',
    );
  }
  if (!Array.isArray(job.followUpComments) || job.followUpComments.length === 0) {
    throw new AppError('No follow-up comments configured on this post', 400, 'VALIDATION_ERROR');
  }

  const channel = job.channelId ? await SocialChannel.findById(job.channelId) : null;
  if (!channel || channel.status !== 'connected') {
    throw new AppError('Connected SocialChannel not found for post', 400, 'VALIDATION_ERROR');
  }
  const accessToken = getDecryptedChannelToken(channel);
  if (!accessToken) {
    throw new AppError('SocialChannel access token is missing', 400, 'VALIDATION_ERROR');
  }

  const adapter = getSocialChannelAdapter(channel.platform);
  await publishPendingFollowUpCommentsForJob(job, channel, adapter, accessToken);
  return job;
}
