import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isObjectStorageConfigured,
  uploadMediaToObjectStorage,
} from '../../core/storage.js';
import {
  getActiveRunwareModels,
  getActiveTextModels,
} from '../admin/platformSettings.service.js';
import { getAiBrain } from '../google/brain.service.js';
import { PostType } from '../posts/posts.model.js';
import { resolveTenantWorkspace } from '../workspaces/workspaces.service.js';
import {
  checkFfmpegAvailable,
  renderImageWithHeadlineOverlay,
  renderLongVideo,
  renderReelVideo,
  renderStoryMedia,
} from './ffmpeg.service.js';
import {
  generateImage,
  getAvailableImageProvider,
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
  const docId =
    config?.googleDocBrainId?.trim() ||
    process.env.DEFAULT_GOOGLE_DOC_BRAIN_ID?.trim() ||
    '';
  const brain = await getAiBrain(docId, { tenantId: params.tenantId });
  return brain.content;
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

    const mediaUrls: string[] = [];
    let firstPath = '';
    let usedImgModel = '';
    let totalImgCost = 0;
    let anyEstimated = false;
    for (let i = 0; i < prompts.length; i += 1) {
      const img = await generateVisualWithHeadline({
        prompt: prompts[i],
        headline: i === 0 ? plan.headline || params.topic : undefined,
      });
      if (!firstPath) firstPath = img.filePath;
      if (!usedImgModel && img.model) usedImgModel = img.model;
      totalImgCost += img.costUsd;
      if (img.costIsEstimated) anyEstimated = true;
      mediaUrls.push(img.publicUrl);
    }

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

  try {
    if (params.postType === 'Story') {
      const prompt = plan.imagePrompt || params.topic;
      const rawImgPath = path.join(tempDir, 'story-raw.png');
      const genImg = await generateImage({
        prompt,
        aspectRatio: '9:16',
        outputFilePath: rawImgPath,
      });

      const voiceText = plan.voiceoverScript?.trim();
      if (voiceText) {
        const audioPath = path.join(tempDir, 'story-voice.mp3');
        await synthesizeSpeech(voiceText, audioPath, params.voiceOverride);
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
      const scenes =
        plan.scenes && plan.scenes.length > 0
          ? plan.scenes
          : [{ visualPrompt: params.topic, narration: plan.caption, durationSec: 8 }];

      const imagePaths: string[] = [];
      let usedImgModel = '';
      let totalImgCost = 0;
      let anyEstimated = false;
      for (let i = 0; i < scenes.length; i += 1) {
        const framePath = path.join(tempDir, `reel-scene-${i}.png`);
        const genImg = await generateImage({
          prompt: scenes[i].visualPrompt || params.topic,
          aspectRatio: '9:16',
          outputFilePath: framePath,
        });
        if (!usedImgModel && genImg.model) usedImgModel = genImg.model;
        totalImgCost += genImg.costUsd ?? 0;
        if (genImg.costIsEstimated !== false) anyEstimated = true;
        imagePaths.push(framePath);
      }

      const narration =
        plan.voiceoverScript?.trim() ||
        scenes.map((s) => s.narration).filter(Boolean).join(' ') ||
        plan.caption;

      const audioPath = path.join(tempDir, 'reel-voice.mp3');
      await synthesizeSpeech(narration, audioPath, params.voiceOverride);

      const filename = `reel-${jobId}.mp4`;
      const outputPath = path.join(UPLOADS_VIDEOS_DIR, filename);
      await renderReelVideo({
        imagePaths,
        audioPath,
        subtitlesText: narration,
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
        usedImageModel: usedImgModel,
        generationCostUsd: totalImgCost + DEFAULT_TEXT_PLAN_EST_USD,
        costIsEstimated: anyEstimated,
        plan,
      };
    }

    // Long_Video (16:9)
    const scenes =
      plan.scenes && plan.scenes.length > 0
        ? plan.scenes
        : [{ visualPrompt: params.topic, narration: plan.caption, durationSec: 10 }];

    const renderedScenes: Array<{ imagePath: string; durationSec: number }> = [];
    let usedImgModel = '';
    let totalImgCost = 0;
    let anyEstimated = false;
    for (let i = 0; i < scenes.length; i += 1) {
      const framePath = path.join(tempDir, `long-scene-${i}.png`);
      const genImg = await generateImage({
        prompt: scenes[i].visualPrompt || params.topic,
        aspectRatio: '16:9',
        outputFilePath: framePath,
      });
      if (!usedImgModel && genImg.model) usedImgModel = genImg.model;
      totalImgCost += genImg.costUsd ?? 0;
      if (genImg.costIsEstimated !== false) anyEstimated = true;
      renderedScenes.push({
        imagePath: framePath,
        durationSec: scenes[i].durationSec || 8,
      });
    }

    const narration =
      plan.voiceoverScript?.trim() ||
      scenes.map((s) => s.narration).filter(Boolean).join(' ') ||
      plan.caption;

    const audioPath = path.join(tempDir, 'long-voice.mp3');
    await synthesizeSpeech(narration, audioPath, params.voiceOverride);

    const filename = `video-${jobId}.mp4`;
    const outputPath = path.join(UPLOADS_VIDEOS_DIR, filename);
    await renderLongVideo({
      scenes: renderedScenes,
      audioPath,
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
      usedImageModel: usedImgModel,
      generationCostUsd: totalImgCost + DEFAULT_TEXT_PLAN_EST_USD,
      costIsEstimated: anyEstimated,
      plan,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
