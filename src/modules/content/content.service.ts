import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getAiBrain } from '../google/brain.service.js';
import { PostType } from '../posts/posts.model.js';
import { resolveTenantWorkspace } from '../workspaces/workspaces.service.js';
import {
  checkFfmpegAvailable,
  renderLongVideo,
  renderReelVideo,
  renderStoryMedia,
} from './ffmpeg.service.js';
import {
  buildPublicUploadUrl,
  generateImage,
  getAvailableImageProvider,
} from './imageGenerator.service.js';
import {
  GeneratedPostPlan,
  generatePostPlan,
  getAvailableTextProvider,
} from './textGenerator.service.js';
import { getAvailableTtsProvider, synthesizeSpeech } from './tts.service.js';

export interface GeneratedContentOutput {
  postType: PostType;
  topic: string;
  caption: string;
  mediaPath: string;
  mediaUrl: string;
  mediaUrls?: string[];
  plan: GeneratedPostPlan;
}

const UPLOADS_VIDEOS_DIR = path.resolve(process.cwd(), 'uploads', 'videos');
const UPLOADS_STORIES_DIR = path.resolve(process.cwd(), 'uploads', 'stories');

export async function getMediaCapabilities() {
  const ffmpeg = await checkFfmpegAvailable();
  return {
    textProvider: getAvailableTextProvider(),
    imageProvider: getAvailableImageProvider(),
    ttsProvider: getAvailableTtsProvider(),
    ffmpeg,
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
      plan,
    };
  }

  if (params.postType === 'Image') {
    const prompt = plan.imagePrompt || params.topic;
    const img = await generateImage({ prompt, aspectRatio: '1:1' });
    return {
      postType: params.postType,
      topic: params.topic,
      caption: plan.caption,
      mediaPath: img.filePath,
      mediaUrl: img.publicUrl,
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
    for (const p of prompts) {
      const img = await generateImage({ prompt: p, aspectRatio: '1:1' });
      if (!firstPath) firstPath = img.filePath;
      mediaUrls.push(img.publicUrl);
    }

    return {
      postType: params.postType,
      topic: params.topic,
      caption: plan.caption,
      mediaPath: firstPath,
      mediaUrl: mediaUrls[0] || '',
      mediaUrls,
      plan,
    };
  }

  const jobId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `aifeedhq-${jobId}-`));

  try {
    if (params.postType === 'Story') {
      const prompt = plan.imagePrompt || params.topic;
      const rawImgPath = path.join(tempDir, 'story-raw.png');
      await generateImage({
        prompt,
        aspectRatio: '9:16',
        outputFilePath: rawImgPath,
      });

      const voiceText = plan.voiceoverScript?.trim();
      if (voiceText) {
        const audioPath = path.join(tempDir, 'story-voice.mp3');
        await synthesizeSpeech(voiceText, audioPath);
        const outputPath = path.join(UPLOADS_STORIES_DIR, `story-${jobId}.mp4`);
        await renderStoryMedia({ imagePath: rawImgPath, audioPath, outputPath });
        return {
          postType: params.postType,
          topic: params.topic,
          caption: plan.caption,
          mediaPath: outputPath,
          mediaUrl: buildPublicUploadUrl(outputPath),
          plan,
        };
      }

      const outputPath = path.join(UPLOADS_STORIES_DIR, `story-${jobId}.jpg`);
      await renderStoryMedia({ imagePath: rawImgPath, outputPath });
      return {
        postType: params.postType,
        topic: params.topic,
        caption: plan.caption,
        mediaPath: outputPath,
        mediaUrl: buildPublicUploadUrl(outputPath),
        plan,
      };
    }

    if (params.postType === 'Reel') {
      const scenes =
        plan.scenes && plan.scenes.length > 0
          ? plan.scenes
          : [{ visualPrompt: params.topic, narration: plan.caption, durationSec: 8 }];

      const imagePaths: string[] = [];
      for (let i = 0; i < scenes.length; i += 1) {
        const framePath = path.join(tempDir, `reel-scene-${i}.png`);
        await generateImage({
          prompt: scenes[i].visualPrompt || params.topic,
          aspectRatio: '9:16',
          outputFilePath: framePath,
        });
        imagePaths.push(framePath);
      }

      const narration =
        plan.voiceoverScript?.trim() ||
        scenes.map((s) => s.narration).filter(Boolean).join(' ') ||
        plan.caption;

      const audioPath = path.join(tempDir, 'reel-voice.mp3');
      await synthesizeSpeech(narration, audioPath);

      const outputPath = path.join(UPLOADS_VIDEOS_DIR, `reel-${jobId}.mp4`);
      await renderReelVideo({
        imagePaths,
        audioPath,
        subtitlesText: narration,
        outputPath,
        tempDir,
      });

      return {
        postType: params.postType,
        topic: params.topic,
        caption: plan.caption,
        mediaPath: outputPath,
        mediaUrl: buildPublicUploadUrl(outputPath),
        plan,
      };
    }

    // Long_Video (16:9)
    const scenes =
      plan.scenes && plan.scenes.length > 0
        ? plan.scenes
        : [{ visualPrompt: params.topic, narration: plan.caption, durationSec: 10 }];

    const renderedScenes: Array<{ imagePath: string; durationSec: number }> = [];
    for (let i = 0; i < scenes.length; i += 1) {
      const framePath = path.join(tempDir, `long-scene-${i}.png`);
      await generateImage({
        prompt: scenes[i].visualPrompt || params.topic,
        aspectRatio: '16:9',
        outputFilePath: framePath,
      });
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
    await synthesizeSpeech(narration, audioPath);

    const outputPath = path.join(UPLOADS_VIDEOS_DIR, `video-${jobId}.mp4`);
    await renderLongVideo({
      scenes: renderedScenes,
      audioPath,
      outputPath,
      tempDir,
    });

    return {
      postType: params.postType,
      topic: params.topic,
      caption: plan.caption,
      mediaPath: outputPath,
      mediaUrl: buildPublicUploadUrl(outputPath),
      plan,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
