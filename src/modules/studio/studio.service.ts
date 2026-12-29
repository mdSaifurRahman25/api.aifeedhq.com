import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { AppError } from '../../core/errors.js';
import { consumeRateLimit } from '../../config/redis.js';
import { recordAiCostTelemetry } from '../admin/costTelemetry.service.js';
import { getEffectiveAiPlatformSettings } from '../admin/platformSettings.service.js';
import { Plan, Subscription } from '../billing/billing.model.js';
import {
  debitTenantCredits,
  getTenantCreditWallet,
  refundTenantCredits,
} from '../billing/credit.service.js';
import { reserveFreeTextDraftQuota } from '../billing/quota.service.js';
import {
  generateImageDraftAsset,
  saveUploadedStudioMedia,
} from '../content/content.service.js';
import { ReelMotionBackdropTheme } from '../content/ffmpeg.service.js';
import {
  matchFinanceSceneForText,
  resolveFinanceSceneAssetPath,
} from '../content/financeLibrary.js';
import {
  HyperFramesTemplateId,
  renderHyperFramesCarouselSlides,
} from '../content/hyperframes.service.js';
import { generateImage, ImageAspectRatio } from '../content/imageGenerator.service.js';
import {
  enhanceVisualPromptWithArtDirection,
  generatePostPlan,
  VideoScenePlan,
} from '../content/textGenerator.service.js';
import { assertContentPolicyAllowed } from '../moderation/contentPolicy.service.js';
import { PostType } from '../posts/posts.model.js';
import {
  resolveTenantWorkspace,
  resolveWorkspaceBrainContent,
} from '../workspaces/workspaces.service.js';

export interface StudioEstimateResult {
  postType: PostType;
  slideCount: number;
  creditCost: number;
  isFreePlan: boolean;
  planCode: string;
  wallet: {
    subscriptionCredits: number;
    topupCredits: number;
    totalBalance: number;
  };
  creditPricing: {
    imageGenerate: number;
    carouselPerSlide: number;
    reel2dBase: number;
    reelPaidVoiceExtra: number;
    longVideoBase: number;
    longVideoPaidVoicePerMin: number;
    signupBonusFreeCredits: number;
  };
}

function assertRefOwnershipIfProvided(
  referenceImages?: string[],
  ownershipConfirmed?: boolean,
): string[] {
  const refs = Array.isArray(referenceImages)
    ? referenceImages.filter((r): r is string => typeof r === 'string' && Boolean(r.trim())).slice(0, 3)
    : [];
  if (refs.length > 0 && ownershipConfirmed !== true) {
    throw new AppError(
      'Please confirm that you own or hold commercial rights to the uploaded reference image(s).',
      400,
      'VALIDATION_ERROR',
    );
  }
  return refs;
}

export type CarouselGenerationMode = 'smart_design' | 'ai_artwork';

export function computeCarouselCreditCost(
  slideCount: number,
  mode: CarouselGenerationMode = 'smart_design',
  perSlideAiCost = 1,
): number {
  const safeSlides = Math.min(10, Math.max(1, Math.round(slideCount || 5)));
  if (mode === 'ai_artwork') {
    return safeSlides * Math.max(1, perSlideAiCost);
  }
  return safeSlides <= 4 ? 1 : 2;
}

export async function getStudioCreditEstimate(params: {
  tenantId: string;
  postType?: PostType;
  slideCount?: number;
  mode?: CarouselGenerationMode;
}): Promise<StudioEstimateResult> {
  const [settings, walletSummary, sub] = await Promise.all([
    getEffectiveAiPlatformSettings(),
    getTenantCreditWallet(params.tenantId),
    Subscription.findOne({ tenantId: params.tenantId }).lean(),
  ]);

  const planCode =
    sub && (sub.status === 'active' || sub.status === 'past_due') ? sub.planCode : 'free';
  const plan = await Plan.findOne({ code: planCode }).lean();
  const isFreePlan = !plan || plan.code === 'free';

  const postType: PostType = params.postType || 'Image';
  const slides = Math.min(10, Math.max(2, Math.round(params.slideCount || 5)));
  const cp = settings.creditPricing;
  const carouselMode: CarouselGenerationMode =
    params.mode === 'ai_artwork' ? 'ai_artwork' : 'smart_design';

  let creditCost = 0;
  if (postType === 'Text') creditCost = 0;
  else if (postType === 'Image' || postType === 'Story') creditCost = cp.imageGenerate;
  else if (postType === 'Carousel') {
    creditCost = computeCarouselCreditCost(slides, carouselMode, cp.carouselPerSlide);
  }
  else if (postType === 'Reel') creditCost = cp.reel2dBase;
  else if (postType === 'Long_Video') creditCost = cp.longVideoBase;

  return {
    postType,
    slideCount: slides,
    creditCost,
    isFreePlan,
    planCode,
    wallet: {
      subscriptionCredits: walletSummary.wallet.subscriptionCredits || 0,
      topupCredits: walletSummary.wallet.topupCredits || 0,
      totalBalance: walletSummary.totalBalance,
    },
    creditPricing: cp,
  };
}

export async function generateStudioTextDraft(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  topic: string;
  instructions?: string;
  visualStyle?: string;
  followUpCommentCount?: number | 'auto';
}): Promise<{ caption: string; followUpComments: string[]; usedTextModel: string }> {
  const cleanTopic = params.topic.trim();
  if (!cleanTopic) {
    throw new AppError('Topic is required', 400, 'VALIDATION_ERROR');
  }

  assertContentPolicyAllowed({
    topic: cleanTopic,
    instructions: params.instructions,
  });

  await reserveFreeTextDraftQuota(params.tenantId);

  const workspace = await resolveTenantWorkspace(params.tenantId, params.workspaceId);
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  const brain = await resolveWorkspaceBrainContent(workspace, { tenantId: params.tenantId });

  const plan = await generatePostPlan({
    brainContent: brain.content,
    postType: 'Text',
    topic: cleanTopic,
    instructions: params.instructions,
    visualStyle: params.visualStyle,
    followUpCommentCount: params.followUpCommentCount,
  });

  await recordAiCostTelemetry({
    tenantId: params.tenantId,
    userId: params.userId,
    workspaceId: workspace._id.toString(),
    postType: 'Text',
    action: 'studio_text_generate',
    topic: cleanTopic,
    creditsCharged: 0,
    items: [
      {
        component: 'llm',
        provider: plan.provider,
        model: plan.model || '',
        units: 1,
        unitLabel: 'draft',
        costUsd: 0.0002,
        isEstimated: true,
      },
    ],
  }).catch(() => undefined);

  return {
    caption: plan.caption,
    followUpComments: plan.followUpComments || [],
    usedTextModel: plan.model || '',
  };
}

export async function generateStudioImageWithCredits(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  topic: string;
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
}) {
  const cleanTopic = params.topic.trim();
  if (!cleanTopic) {
    throw new AppError('Topic is required', 400, 'VALIDATION_ERROR');
  }

  const refs = assertRefOwnershipIfProvided(params.referenceImages, params.ownershipConfirmed);

  assertContentPolicyAllowed({
    topic: cleanTopic,
    instructions: params.instructions,
    caption: params.existingCaption,
    title: params.existingHeadline,
  });

  const [workspace, settings] = await Promise.all([
    resolveTenantWorkspace(params.tenantId, params.workspaceId),
    getEffectiveAiPlatformSettings(),
  ]);
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  const brain = await resolveWorkspaceBrainContent(workspace, { tenantId: params.tenantId });

  const costCredits = settings.creditPricing.imageGenerate;
  const debitKey = `studio-img:${params.tenantId}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;

  await debitTenantCredits({
    tenantId: params.tenantId,
    userId: params.userId,
    amount: costCredits,
    action: params.regenerateImageOnly ? 'studio_image_regenerate' : 'studio_image_generate',
    idempotencyKey: debitKey,
    referenceType: 'studio_image',
    description: `${params.regenerateImageOnly ? 'Regenerated' : 'Generated'} Studio Image: ${cleanTopic.slice(0, 60)}`,
  });

  try {
    const draft = await generateImageDraftAsset({
      postType: 'Image',
      topic: cleanTopic,
      brainContent: brain.content,
      instructions: params.instructions,
      visualStyle: params.visualStyle,
      colorMood: params.colorMood,
      headlineMode: params.headlineMode,
      referenceImages: refs,
      aspectRatio: params.aspectRatio,
      regenerateImageOnly: params.regenerateImageOnly,
      existingCaption: params.existingCaption,
      existingHeadline: params.existingHeadline,
      followUpCommentCount: params.followUpCommentCount,
      existingFollowUpComments: params.existingFollowUpComments,
    });

    await recordAiCostTelemetry({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: workspace._id.toString(),
      postType: 'Image',
      action: params.regenerateImageOnly ? 'studio_image_regenerate' : 'studio_image_generate',
      topic: cleanTopic,
      creditsCharged: costCredits,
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

    const updatedWallet = await getTenantCreditWallet(params.tenantId);

    return {
      draft: {
        postType: 'Image' as const,
        topic: draft.topic,
        caption: draft.caption,
        followUpComments: draft.followUpComments || [],
        headline: draft.headline,
        aspectRatio: draft.aspectRatio,
        imageDataUrl: draft.imageDataUrl,
        imagePrompt: draft.imagePrompt,
      },
      creditsCharged: costCredits,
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
      reason: `Auto-refunded ${costCredits} credit(s) after Studio Image failure.`,
    }).catch(() => undefined);
    throw err;
  }
}

export interface StudioCarouselSlideResult {
  index: number;
  headline: string;
  imagePrompt: string;
  imageDataUrl: string;
  usedImageProvider: string;
  usedImageModel: string;
}

function normalizeCarouselAspect(raw?: ImageAspectRatio): ImageAspectRatio {
  if (raw === '1:1' || raw === '4:5' || raw === '9:16') return raw;
  return '4:5';
}

function normalizeSmartCarouselAspect(raw?: ImageAspectRatio): '4:5' | '1:1' | '9:16' {
  if (raw === '1:1' || raw === '9:16' || raw === '4:5') return raw;
  return '4:5';
}

function decodeOptionalDataUrlImage(dataUrl: string): { ext: string; buffer: Buffer } | null {
  const match = dataUrl.trim().match(/^data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) return null;
  const sub = match[1].toLowerCase();
  const ext = sub.includes('png') ? '.png' : sub.includes('webp') ? '.webp' : '.jpg';
  return { ext, buffer: Buffer.from(match[2].replace(/\s+/g, ''), 'base64') };
}

export async function generateStudioCarouselWithCredits(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  topic: string;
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
}) {
  const cleanTopic = params.topic.trim();
  if (!cleanTopic) {
    throw new AppError('Topic is required', 400, 'VALIDATION_ERROR');
  }

  const refs = assertRefOwnershipIfProvided(params.referenceImages, params.ownershipConfirmed);

  assertContentPolicyAllowed({
    topic: cleanTopic,
    instructions: params.instructions,
  });

  const slideCount = Math.min(10, Math.max(2, Math.round(params.slideCount || 5)));
  const mode: CarouselGenerationMode =
    params.mode === 'ai_artwork' ? 'ai_artwork' : 'smart_design';
  const aspectRatio = normalizeCarouselAspect(params.aspectRatio);
  const headlineMode = params.headlineMode === 'ai_text' ? 'ai_text' : 'clean';

  const [workspace, settings] = await Promise.all([
    resolveTenantWorkspace(params.tenantId, params.workspaceId),
    getEffectiveAiPlatformSettings(),
  ]);
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  const brain = await resolveWorkspaceBrainContent(workspace, { tenantId: params.tenantId });

  const totalCredits = computeCarouselCreditCost(
    slideCount,
    mode,
    settings.creditPricing.carouselPerSlide,
  );
  const debitKey = `studio-car:${params.tenantId}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;

  await debitTenantCredits({
    tenantId: params.tenantId,
    userId: params.userId,
    amount: totalCredits,
    action: mode === 'smart_design' ? 'studio_carousel_smart_generate' : 'studio_carousel_generate',
    idempotencyKey: debitKey,
    referenceType: 'studio_carousel',
    description: `Generated ${slideCount}-slide ${mode === 'smart_design' ? 'Smart Design' : 'AI Artwork'} Carousel: ${cleanTopic.slice(0, 50)}`,
  });

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-carousel-studio-'));

  try {
    const consistencyHint = [
      `Create a cohesive ${slideCount}-slide visual series sharing ONE consistent character/subject identity, consistent art style, consistent color palette, and unified lighting.`,
      params.visualStyle ? `Style: ${params.visualStyle}.` : '',
      params.colorMood && params.colorMood !== 'auto' ? `Palette mood: ${params.colorMood}.` : '',
      params.instructions ? `User direction: ${params.instructions}.` : '',
    ]
      .filter(Boolean)
      .join(' ');

    const plan = await generatePostPlan({
      brainContent: brain.content,
      postType: 'Carousel',
      topic: `${cleanTopic} (Design exactly ${slideCount} cohesive carousel slides)`,
      instructions: consistencyHint,
      visualStyle: params.visualStyle,
      colorMood: params.colorMood,
      headlineMode,
      referenceImagesCount: refs.length,
    });

    const rawScenes: VideoScenePlan[] = Array.isArray(plan.scenes) ? plan.scenes : [];

    if (mode === 'smart_design') {
      const refImagePaths: string[] = [];
      for (let i = 0; i < refs.length; i += 1) {
        const decoded = decodeOptionalDataUrlImage(refs[i]);
        if (decoded) {
          const p = path.join(tempDir, `ref-upload-${i}${decoded.ext}`);
          await fs.writeFile(p, decoded.buffer);
          refImagePaths.push(p);
        }
      }

      const usedGraphicIds = new Set<string>();
      const smartSlidesInput = Array.from({ length: slideCount }, (_, idx) => {
        const sc = rawScenes[idx];
        const rawHeading =
          sc?.narration?.trim() ||
          (idx === 0 ? plan.headline?.trim() || cleanTopic : `${cleanTopic} — Point ${idx + 1}`);
        const headline =
          rawHeading.length > 72
            ? rawHeading.slice(0, 68).replace(/\s+\S*$/, '')
            : rawHeading;
        const bodyCandidate =
          rawHeading.length > 72
            ? rawHeading
            : sc?.visualPrompt && !/^[A-Za-z0-9\s,.;:'"-]{25,}$/.test(sc.visualPrompt)
              ? sc.visualPrompt.trim()
              : '';
        const matched = matchFinanceSceneForText(
          `${cleanTopic} ${rawHeading} ${sc?.visualPrompt || ''}`,
          idx,
          usedGraphicIds,
        );
        const graphicPath = resolveFinanceSceneAssetPath(matched.sceneVisualId);
        const customImagePath = refImagePaths[idx] || (idx === 0 ? refImagePaths[0] : undefined);
        return {
          index: idx,
          headline,
          bodyText: bodyCandidate,
          graphicPath,
          customImagePath,
        };
      });

      const smartOutDir = path.join(tempDir, 'smart-slides');
      const rendered = await renderHyperFramesCarouselSlides({
        topic: cleanTopic,
        aspectRatio: normalizeSmartCarouselAspect(aspectRatio),
        slides: smartSlidesInput,
        outputDir: smartOutDir,
        templateId: params.templateId || 'auto',
        templateSeed: `${params.workspaceId}:${cleanTopic}:${Date.now()}`,
        backdropTheme: params.backdropTheme,
      });

      const renderedSlides = await Promise.all(
        rendered.slidePaths.map(async (pngPath, idx) => {
          const buf = await fs.readFile(pngPath);
          return {
            index: idx,
            headline: smartSlidesInput[idx].headline,
            bodyText: smartSlidesInput[idx].bodyText || '',
            imagePrompt: smartSlidesInput[idx].bodyText || smartSlidesInput[idx].headline,
            imageDataUrl: `data:image/png;base64,${buf.toString('base64')}`,
            usedImageProvider: 'hyperframes',
            usedImageModel: rendered.template,
          };
        }),
      );

      await recordAiCostTelemetry({
        tenantId: params.tenantId,
        userId: params.userId,
        workspaceId: workspace._id.toString(),
        postType: 'Carousel',
        action: 'studio_carousel_smart_generate',
        topic: cleanTopic,
        creditsCharged: totalCredits,
        items: [
          {
            component: 'llm',
            provider: plan.provider,
            model: plan.model || '',
            units: 1,
            unitLabel: 'plan',
            costUsd: 0.0003,
            isEstimated: true,
          },
        ],
      }).catch(() => undefined);

      const updatedWallet = await getTenantCreditWallet(params.tenantId);
      return {
        mode: 'smart_design' as const,
        template: rendered.template,
        caption: plan.caption,
        aspectRatio,
        consistencyNote: consistencyHint,
        slides: renderedSlides,
        creditsCharged: totalCredits,
        wallet: {
          subscriptionCredits: updatedWallet.wallet.subscriptionCredits || 0,
          topupCredits: updatedWallet.wallet.topupCredits || 0,
          totalBalance: updatedWallet.totalBalance,
        },
      };
    }

    const slidesPlan = Array.from({ length: slideCount }, (_, idx) => {
      const sc = rawScenes[idx];
      const slideHeading =
        sc?.narration?.trim() ||
        (idx === 0 ? plan.headline?.trim() || cleanTopic : `${cleanTopic} — Point ${idx + 1}`);
      const baseVisual =
        sc?.visualPrompt?.trim() ||
        `${cleanTopic} visual slide ${idx + 1}, focused hero composition`;
      const enrichedPrompt = enhanceVisualPromptWithArtDirection({
        basePrompt: `${baseVisual}. Consistent series identity: ${consistencyHint}`,
        headlineText: slideHeading,
        visualStyle: params.visualStyle,
        colorMood: params.colorMood,
        headlineMode,
        referenceImagesCount: refs.length,
      });
      return {
        index: idx,
        headline: slideHeading,
        imagePrompt: enrichedPrompt,
      };
    });

    // Generate Slide 1 first to anchor series style/consistency before Slides 2..N
    const renderOneSlide = async (item: {
      index: number;
      headline: string;
      imagePrompt: string;
    }) => {
      const outPath = path.join(tempDir, `slide-${item.index}.png`);
      const gen = await generateImage({
        prompt: item.imagePrompt,
        aspectRatio,
        outputFilePath: outPath,
        allowText: headlineMode === 'ai_text',
        referenceImages: refs.length > 0 ? refs : undefined,
      });
      const buf = await fs.readFile(outPath);
      return {
        index: item.index,
        headline: item.headline,
        imagePrompt: item.imagePrompt,
        imageDataUrl: `data:image/png;base64,${buf.toString('base64')}`,
        usedImageProvider: gen.provider,
        usedImageModel: gen.model || '',
        costUsd: gen.costUsd ?? 0,
        costIsEstimated: gen.costIsEstimated !== false,
      };
    };

    const slideOne = await renderOneSlide(slidesPlan[0]);
    const restResults: Array<Awaited<ReturnType<typeof renderOneSlide>>> = [];
    const remaining = slidesPlan.slice(1);
    for (let i = 0; i < remaining.length; i += 2) {
      const pair = remaining.slice(i, i + 2);
      const batch = await Promise.all(pair.map((item) => renderOneSlide(item)));
      restResults.push(...batch);
    }

    const allRendered = [slideOne, ...restResults].sort((a, b) => a.index - b.index);
    const totalImageCostUsd = allRendered.reduce((acc, s) => acc + s.costUsd, 0);

    await recordAiCostTelemetry({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: workspace._id.toString(),
      postType: 'Carousel',
      action: 'studio_carousel_generate',
      topic: cleanTopic,
      creditsCharged: totalCredits,
      items: [
        {
          component: 'image',
          provider: slideOne.usedImageProvider || 'runware',
          model: slideOne.usedImageModel || '',
          units: slideCount,
          unitLabel: 'slides',
          costUsd: totalImageCostUsd,
          isEstimated: allRendered.some((s) => s.costIsEstimated),
        },
        {
          component: 'llm',
          provider: plan.provider,
          model: plan.model || '',
          units: 1,
          unitLabel: 'plan',
          costUsd: 0.0003,
          isEstimated: true,
        },
      ],
    }).catch(() => undefined);

    const updatedWallet = await getTenantCreditWallet(params.tenantId);

    return {
      mode: 'ai_artwork' as const,
      caption: plan.caption,
      aspectRatio,
      consistencyNote: consistencyHint,
      slides: allRendered.map((s) => ({
        index: s.index,
        headline: s.headline,
        imagePrompt: s.imagePrompt,
        imageDataUrl: s.imageDataUrl,
        usedImageProvider: s.usedImageProvider,
        usedImageModel: s.usedImageModel,
      })),
      creditsCharged: totalCredits,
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
      reason: `Auto-refunded ${totalCredits} credit(s) after Carousel generation failure.`,
    }).catch(() => undefined);
    throw err;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function regenerateStudioCarouselSlideWithCredits(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  topic: string;
  slideIndex: number;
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
}) {
  const cleanTopic = params.topic.trim();
  if (!cleanTopic) {
    throw new AppError('Topic is required', 400, 'VALIDATION_ERROR');
  }
  const refs = assertRefOwnershipIfProvided(params.referenceImages, params.ownershipConfirmed);

  assertContentPolicyAllowed({
    topic: cleanTopic,
    instructions: params.instructions,
    title: params.headline,
  });

  if (!mongoose.Types.ObjectId.isValid(params.workspaceId)) {
    throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
  }

  const [workspace, settings] = await Promise.all([
    resolveTenantWorkspace(params.tenantId, params.workspaceId),
    getEffectiveAiPlatformSettings(),
  ]);
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  const mode: CarouselGenerationMode =
    params.mode === 'ai_artwork' ? 'ai_artwork' : 'smart_design';
  const aspectRatio = normalizeCarouselAspect(params.aspectRatio);

  if (mode === 'smart_design') {
    const rl = await consumeRateLimit(`smart-car-rerender:${params.tenantId}`, 30, 3600);
    if (!rl.allowed) {
      throw new AppError(
        'Too many slide re-renders in one hour. Please try again shortly.',
        429,
        'RATE_LIMITED',
      );
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-smart-car-slide-'));
    try {
      const headline = (params.headline || `${cleanTopic} — Slide ${params.slideIndex + 1}`).trim();
      const bodyText = (params.bodyText || '').trim();
      const matched = matchFinanceSceneForText(
        `${cleanTopic} ${headline} ${bodyText}`,
        params.slideIndex,
      );
      const graphicPath = resolveFinanceSceneAssetPath(matched.sceneVisualId);

      let customImagePath: string | undefined;
      if (refs[0]) {
        const decoded = decodeOptionalDataUrlImage(refs[0]);
        if (decoded) {
          customImagePath = path.join(tempDir, `ref${decoded.ext}`);
          await fs.writeFile(customImagePath, decoded.buffer);
        }
      }

      const rendered = await renderHyperFramesCarouselSlides({
        topic: cleanTopic,
        aspectRatio: normalizeSmartCarouselAspect(aspectRatio),
        slides: [
          {
            index: params.slideIndex,
            badgeText: `STEP ${String(params.slideIndex + 1).padStart(2, '0')}`,
            headline,
            bodyText,
            graphicPath,
            customImagePath,
          },
        ],
        outputDir: path.join(tempDir, 'out'),
        templateId: params.templateId || 'auto',
        templateSeed: `${params.workspaceId}:${cleanTopic}`,
        backdropTheme: params.backdropTheme,
      });

      const buf = await fs.readFile(rendered.slidePaths[0]);
      const updatedWallet = await getTenantCreditWallet(params.tenantId);

      return {
        slideIndex: params.slideIndex,
        imagePrompt: bodyText || headline,
        imageDataUrl: `data:image/png;base64,${buf.toString('base64')}`,
        creditsCharged: 0,
        wallet: {
          subscriptionCredits: updatedWallet.wallet.subscriptionCredits || 0,
          topupCredits: updatedWallet.wallet.topupCredits || 0,
          totalBalance: updatedWallet.totalBalance,
        },
      };
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const costCredits = settings.creditPricing.carouselPerSlide;
  const headlineMode = params.headlineMode === 'ai_text' ? 'ai_text' : 'clean';
  const debitKey = `studio-car-slide:${params.tenantId}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;

  await debitTenantCredits({
    tenantId: params.tenantId,
    userId: params.userId,
    amount: costCredits,
    action: 'studio_carousel_regenerate_slide',
    idempotencyKey: debitKey,
    referenceType: 'studio_carousel',
    description: `Regenerated Carousel slide #${params.slideIndex + 1}: ${cleanTopic.slice(0, 50)}`,
  });

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-car-slide-'));
  const outPath = path.join(tempDir, 'slide.png');

  try {
    const prompt = enhanceVisualPromptWithArtDirection({
      basePrompt:
        params.visualPrompt?.trim() ||
        `${cleanTopic} carousel slide ${params.slideIndex + 1} visual composition. ${params.consistencyNote || ''}`,
      headlineText: params.headline,
      visualStyle: params.visualStyle,
      colorMood: params.colorMood,
      headlineMode,
      referenceImagesCount: refs.length,
    });

    const gen = await generateImage({
      prompt,
      aspectRatio,
      outputFilePath: outPath,
      allowText: headlineMode === 'ai_text',
      referenceImages: refs.length > 0 ? refs : undefined,
    });
    const buf = await fs.readFile(outPath);

    await recordAiCostTelemetry({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: workspace._id.toString(),
      postType: 'Carousel',
      action: 'studio_carousel_regenerate_slide',
      topic: cleanTopic,
      creditsCharged: costCredits,
      items: [
        {
          component: 'image',
          provider: gen.provider,
          model: gen.model || '',
          units: 1,
          unitLabel: 'slide',
          costUsd: gen.costUsd ?? 0,
          isEstimated: gen.costIsEstimated !== false,
        },
      ],
    }).catch(() => undefined);

    const updatedWallet = await getTenantCreditWallet(params.tenantId);

    return {
      slideIndex: params.slideIndex,
      imagePrompt: prompt,
      imageDataUrl: `data:image/png;base64,${buf.toString('base64')}`,
      creditsCharged: costCredits,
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
      reason: `Auto-refunded ${costCredits} credit(s) after Carousel slide failure.`,
    }).catch(() => undefined);
    throw err;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function uploadStudioMediaBatch(params: {
  tenantId: string;
  postType: PostType;
  items: Array<{ dataUrl: string }>;
}): Promise<{ assets: Array<{ mediaUrl: string; mediaPath: string }> }> {
  if (!Array.isArray(params.items) || params.items.length === 0 || params.items.length > 10) {
    throw new AppError('Provide between 1 and 10 media images to upload', 400, 'VALIDATION_ERROR');
  }
  const assets: Array<{ mediaUrl: string; mediaPath: string }> = [];
  for (const item of params.items) {
    const saved = await saveUploadedStudioMedia({
      dataUrl: item.dataUrl,
      postType: params.postType,
    });
    assets.push(saved);
  }
  return { assets };
}
