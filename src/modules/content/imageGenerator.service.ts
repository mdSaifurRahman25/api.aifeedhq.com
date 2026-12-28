import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildLocalPublicUploadUrl,
  uploadMediaToObjectStorage,
} from '../../core/storage.js';
import {
  estimateCostForImageModel,
  getActiveOpenRouterImageFallbackConfig,
  getActiveRunwareModels,
} from '../admin/platformSettings.service.js';
import {
  OpenRouterImageError,
  parseSourceImagesForOpenRouter,
  requestOpenRouterImage,
} from './openrouterImage.service.js';
import {
  AiConfigError,
  extractEnglishVisualKeywords,
  hasUsableEnglishVisualPrompt,
} from './textGenerator.service.js';

export type ImageProvider = 'runware' | 'openrouter' | 'gemini';
export type ImageAspectRatio = '1:1' | '4:5' | '2:3' | '9:16' | '16:9';
export type ImageOutputFormat = 'PNG' | 'JPG' | 'WEBP';

export interface PromptSanitizeOptions {
  isProprietary?: boolean;
  allowText?: boolean;
  fallbackTopic?: string;
}

export interface GeneratedImageResult {
  filePath: string;
  publicUrl: string;
  provider: ImageProvider;
  model?: string;
  costUsd?: number;
  costIsEstimated?: boolean;
}

interface RunwareModelConfig {
  id: string;
  label: string;
  steps?: number;
  CFGScale?: number;
}

/**
 * Ordered 4-model Runware AIR generation chain (from primary default to high-realism flagship):
 * 1) bytedance:seedream@5.5 — Seedream 5.5 (Active #1 · Balanced Quality, ~$0.02/img)
 * 2) meta:muse@image        — Meta Muse Image (Sharp Scene & Composition, ~$0.01/img)
 * 3) openai:gpt-image@2     — OpenAI GPT Image 2 (Rich Context & Story, ~$0.04/img)
 * 4) google:4@3             — Google Gemini 3.1 Flash Image (Flagship Photoreal, ~$0.067/img)
 */
export const DEFAULT_RUNWARE_MODELS: readonly RunwareModelConfig[] = [
  { id: 'bytedance:seedream@5.5', label: 'Seedream 5.5' },
  { id: 'meta:muse@image', label: 'Meta Muse Image' },
  { id: 'openai:gpt-image@2', label: 'OpenAI GPT Image 2' },
  { id: 'google:4@3', label: 'Google Gemini 3.1 Flash Image' },
] as const;

const MODEL_DEFAULTS_BY_ID = new Map<string, RunwareModelConfig>(
  DEFAULT_RUNWARE_MODELS.map((m) => [m.id, m]),
);

const UPLOADS_IMAGES_DIR = path.resolve(process.cwd(), 'uploads', 'images');

export function getRunwareModelChain(): string[] {
  const configuredPrimary = process.env.RUNWARE_MODEL?.trim() || '';
  const configuredFallbacks = (process.env.RUNWARE_FALLBACK_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const ordered = [
    ...(configuredPrimary ? [configuredPrimary] : []),
    ...configuredFallbacks,
    ...DEFAULT_RUNWARE_MODELS.map((m) => m.id),
  ];

  return ordered.filter((id, idx, arr) => Boolean(id) && arr.indexOf(id) === idx);
}

export function getAvailableImageProvider(): ImageProvider | null {
  if (process.env.RUNWARE_API_KEY?.trim()) return 'runware';
  if (process.env.OPENROUTER_API_KEY?.trim()) return 'openrouter';
  if (process.env.GEMINI_API_KEY?.trim()) return 'gemini';
  return null;
}

function isProprietaryRunwareModel(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  return (
    lower.startsWith('bytedance:') ||
    lower.startsWith('meta:') ||
    lower.startsWith('openai:') ||
    lower.startsWith('google:')
  );
}

function dimensionsForAspect(
  aspectRatio: ImageAspectRatio,
  modelId?: string,
): {
  width: number;
  height: number;
} {
  const lower = (modelId || '').trim().toLowerCase();
  if (lower.startsWith('meta:muse')) {
    if (aspectRatio === '9:16') return { width: 1152, height: 2048 };
    if (aspectRatio === '16:9') return { width: 2048, height: 1152 };
    if (aspectRatio === '4:5') return { width: 1408, height: 1792 };
    if (aspectRatio === '2:3') return { width: 1280, height: 1920 };
    return { width: 1600, height: 1600 };
  }
  if (lower.startsWith('openai:')) {
    if (aspectRatio === '9:16' || aspectRatio === '2:3' || aspectRatio === '4:5') {
      return { width: 1024, height: 1536 };
    }
    if (aspectRatio === '16:9') return { width: 1536, height: 1024 };
    return { width: 1024, height: 1024 };
  }
  if (lower.startsWith('google:4@3')) {
    if (aspectRatio === '9:16') return { width: 768, height: 1376 };
    if (aspectRatio === '16:9') return { width: 1376, height: 768 };
    if (aspectRatio === '4:5') return { width: 896, height: 1152 };
    if (aspectRatio === '2:3') return { width: 832, height: 1248 };
    return { width: 1024, height: 1024 };
  }
  if (aspectRatio === '9:16') return { width: 768, height: 1344 };
  if (aspectRatio === '16:9') return { width: 1344, height: 768 };
  if (aspectRatio === '4:5') return { width: 896, height: 1152 };
  if (aspectRatio === '2:3') return { width: 832, height: 1248 };
  return { width: 1024, height: 1024 };
}

/**
 * Strips non-Latin scripts (such as Bengali/Devanagari/Arabic) that diffusion models
 * render as unreadable gibberish, and sanitizes banned pig imagery without smothering
 * instruction-following models with excessive negative-list clutter.
 */
export function sanitizeImagePromptForDiffusion(
  rawPrompt: string,
  options?: PromptSanitizeOptions,
): string {
  const cleaned = rawPrompt
    .replace(/[\u0980-\u09FF\u0900-\u097F\u0600-\u06FF\u4E00-\u9FFF]+/g, ' ')
    .replace(/\bpiggy[\s-]*banks?\b/gi, 'clear glass savings jar with gold coins')
    .replace(/\b(?:piglets?|pigs?|hogs?|swine)\b/gi, 'gold savings coins')
    .replace(/\s+/g, ' ')
    .trim();

  const fallbackSubject = extractEnglishVisualKeywords(options?.fallbackTopic);
  const resolvedFallbackSubject =
    fallbackSubject.length >= 4
      ? fallbackSubject
      : 'modern business technology and digital workflow innovation';

  const base = hasUsableEnglishVisualPrompt(cleaned)
    ? cleaned
    : `Clean modern 3D visual metaphor and sleek technology workspace objects representing ${resolvedFallbackSubject}, glowing digital interface elements, dramatic studio lighting, rich contrast, no random people portraits`;

  if (options?.allowText) {
    return base;
  }

  if (options?.isProprietary) {
    return /\btext-free|no text\b/i.test(base)
      ? base
      : `${base}, clean visual artwork free of text captions or watermarks`;
  }

  if (/\bno text\b/i.test(base) && /\bno letters\b/i.test(base)) {
    return `${base}, no pigs, no piggy banks`;
  }

  return `${base}, purely visual scene, strictly no text, no words, no letters, no numbers, no tables, no charts, no watermark, no pigs, no piggy banks`;
}

function supportsRunwareReferenceImages(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  return (
    lower.startsWith('bytedance:seedream') ||
    lower.startsWith('openai:') ||
    lower.startsWith('google:')
  );
}

async function callSingleRunwareModel(params: {
  apiKey: string;
  model: string;
  steps?: number;
  cfgScale?: number;
  estimatedCostUsd?: number;
  prompt: string;
  width: number;
  height: number;
  outputFormat?: ImageOutputFormat;
  allowText?: boolean;
  fallbackTopic?: string;
  referenceImages?: string[];
}): Promise<{ buffer: Buffer; costUsd: number; costIsEstimated: boolean }> {
  const defaults = MODEL_DEFAULTS_BY_ID.get(params.model);
  const effectiveSteps = params.steps ?? defaults?.steps;
  const effectiveCfgScale = params.cfgScale ?? defaults?.CFGScale;
  const proprietary = isProprietaryRunwareModel(params.model);
  const safePrompt = sanitizeImagePromptForDiffusion(params.prompt, {
    isProprietary: proprietary,
    allowText: params.allowText,
    fallbackTopic: params.fallbackTopic,
  });
  const refs = (params.referenceImages || []).filter((r) => Boolean(r?.trim())).slice(0, 3);
  const taskPayload: Record<string, unknown> = {
    taskType: 'imageInference',
    taskUUID: crypto.randomUUID(),
    positivePrompt: safePrompt,
    model: params.model,
    width: params.width,
    height: params.height,
    numberResults: 1,
    outputType: 'URL',
    outputFormat: params.outputFormat || 'PNG',
    includeCost: true,
  };

  if (refs.length > 0 && supportsRunwareReferenceImages(params.model)) {
    taskPayload.inputs = { referenceImages: refs };
  }

  if (!proprietary) {
    if (typeof effectiveSteps === 'number') {
      taskPayload.steps = effectiveSteps;
    }
    if (typeof effectiveCfgScale === 'number') {
      taskPayload.CFGScale = effectiveCfgScale;
      if (effectiveCfgScale > 1) {
        taskPayload.negativePrompt =
          'text, words, letters, typography, numbers, table, chart, infographic labels, watermark, logo, garbled script, pig, pigs, piggy bank, swine';
      }
    }
  }

  const res = await fetch('https://api.runware.ai/v1', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify([taskPayload]),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text();
    const error = new Error(
      `Runware API error (${res.status}) [${params.model}]: ${errText.slice(0, 300)}`,
    ) as Error & { statusCode?: number };
    error.statusCode = res.status;
    throw error;
  }

  const json = (await res.json()) as {
    data?: Array<{ imageURL?: string; imageBase64Data?: string; cost?: number }>;
    errors?: Array<{ message?: string }>;
  };

  if (json.errors && json.errors.length > 0) {
    throw new Error(
      `Runware error [${params.model}]: ${json.errors[0]?.message || 'Unknown error'}`,
    );
  }

  const item = json.data?.[0];
  const hasExactCost = typeof item?.cost === 'number' && Number.isFinite(item.cost);
  const costUsd = hasExactCost
    ? item!.cost!
    : params.estimatedCostUsd ?? estimateCostForImageModel(params.model);
  const costIsEstimated = !hasExactCost;

  if (item?.imageBase64Data) {
    return { buffer: Buffer.from(item.imageBase64Data, 'base64'), costUsd, costIsEstimated };
  }
  if (!item?.imageURL) {
    throw new Error(`Runware [${params.model}] did not return an imageURL`);
  }

  const imgRes = await fetch(item.imageURL, { signal: AbortSignal.timeout(30_000) });
  if (!imgRes.ok) {
    throw new Error(
      `Failed to download Runware image (${imgRes.status}) [${params.model}]`,
    );
  }
  return {
    buffer: Buffer.from(await imgRes.arrayBuffer()),
    costUsd,
    costIsEstimated,
  };
}

async function generateWithRunware(
  prompt: string,
  aspectRatio: ImageAspectRatio,
  outputFormat: ImageOutputFormat = 'PNG',
  options?: { allowText?: boolean; fallbackTopic?: string; referenceImages?: string[] },
): Promise<{
  buffer: Buffer;
  model: string;
  costUsd: number;
  costIsEstimated: boolean;
}> {
  const apiKey = process.env.RUNWARE_API_KEY!.trim();
  const configuredModels = await getActiveRunwareModels();
  const orderedModels =
    options?.referenceImages && options.referenceImages.length > 0
      ? [
          ...configuredModels.filter((m) => supportsRunwareReferenceImages(m.id)),
          ...configuredModels.filter((m) => !supportsRunwareReferenceImages(m.id)),
        ]
      : configuredModels;
  const failures: string[] = [];

  for (const modelCfg of orderedModels) {
    try {
      const { width, height } = dimensionsForAspect(aspectRatio, modelCfg.id);
      const res = await callSingleRunwareModel({
        apiKey,
        model: modelCfg.id,
        steps: modelCfg.steps,
        cfgScale: modelCfg.cfgScale,
        estimatedCostUsd: modelCfg.estimatedCostPerImageUsd,
        prompt,
        width,
        height,
        outputFormat,
        allowText: options?.allowText,
        fallbackTopic: options?.fallbackTopic,
        referenceImages: options?.referenceImages,
      });
      return {
        buffer: res.buffer,
        model: modelCfg.id,
        costUsd: res.costUsd,
        costIsEstimated: res.costIsEstimated,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const statusCode = (err as { statusCode?: number })?.statusCode;
      failures.push(`${modelCfg.id}: ${msg}`);
      console.warn(`[image:runware] ${msg}`);
      // Invalid API key (401/403) will fail across every Runware model; stop retrying Runware models
      if (statusCode === 401 || statusCode === 403) {
        break;
      }
    }
  }

  throw new Error(`All Runware models failed (${failures.join(' | ')})`);
}

async function generateWithOpenRouterFallback(
  prompt: string,
  aspectRatio: ImageAspectRatio,
  options?: { allowText?: boolean; fallbackTopic?: string; referenceImages?: string[] },
): Promise<{
  buffer: Buffer;
  model: string;
  costUsd: number;
  costIsEstimated: boolean;
}> {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is not configured');
  }

  const fallbackCfg = await getActiveOpenRouterImageFallbackConfig();
  if (!fallbackCfg.enabled) {
    throw new Error('OpenRouter image fallback is disabled by Super Admin');
  }

  const safePrompt = sanitizeImagePromptForDiffusion(prompt, {
    isProprietary: true,
    allowText: options?.allowText,
    fallbackTopic: options?.fallbackTopic,
  });
  const sourceImages =
    options?.referenceImages && options.referenceImages.length > 0
      ? await parseSourceImagesForOpenRouter(options.referenceImages)
      : undefined;

  const failures: string[] = [];
  for (const modelCfg of fallbackCfg.models) {
    try {
      const res = await requestOpenRouterImage({
        model: modelCfg.id,
        prompt: safePrompt,
        aspectRatio,
        quality: fallbackCfg.quality,
        sourceImages: sourceImages && sourceImages.length > 0 ? sourceImages : undefined,
      });
      const hasExact = typeof res.costUsd === 'number' && Number.isFinite(res.costUsd);
      return {
        buffer: res.buffer,
        model: `openrouter:${modelCfg.id}`,
        costUsd: hasExact ? res.costUsd! : modelCfg.estimatedCostPerImageUsd ?? 0.04,
        costIsEstimated: !hasExact,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failures.push(`${modelCfg.id}: ${msg}`);
      console.warn(`[image:openrouter] ${msg}`);
      if (err instanceof OpenRouterImageError && err.skipRemainingModels) {
        break;
      }
    }
  }

  throw new Error(`All OpenRouter fallback image models failed (${failures.join(' | ')})`);
}

async function generateWithGeminiImagen(
  prompt: string,
  aspectRatio: ImageAspectRatio,
): Promise<Buffer> {
  const apiKey = process.env.GEMINI_API_KEY!;
  const model = process.env.GEMINI_IMAGE_MODEL || 'imagen-3.0-generate-002';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:predict?key=${encodeURIComponent(apiKey)}`;
  const geminiAspect =
    aspectRatio === '4:5' || aspectRatio === '2:3' ? '3:4' : aspectRatio;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      instances: [{ prompt }],
      parameters: {
        sampleCount: 1,
        aspectRatio: geminiAspect,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini Imagen API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = (await res.json()) as {
    predictions?: Array<{ bytesBase64Encoded?: string }>;
  };
  const b64 = data.predictions?.[0]?.bytesBase64Encoded;
  if (!b64) {
    throw new Error('Gemini Imagen did not return image bytes');
  }

  return Buffer.from(b64, 'base64');
}

export function buildPublicUploadUrl(filePath: string): string {
  return buildLocalPublicUploadUrl(filePath);
}

/**
 * Generates an image via Runware primary -> OpenRouter Image fallback -> Gemini Imagen backup
 * and saves it to disk (plus Cloudflare R2 / S3 object storage when configured).
 */
export async function generateImage(params: {
  prompt: string;
  aspectRatio?: ImageAspectRatio;
  outputFilePath?: string;
  outputFormat?: ImageOutputFormat;
  allowText?: boolean;
  fallbackTopic?: string;
  referenceImages?: string[];
}): Promise<GeneratedImageResult> {
  const hasRunware = Boolean(process.env.RUNWARE_API_KEY?.trim());
  const hasOpenRouter = Boolean(process.env.OPENROUTER_API_KEY?.trim());
  const hasGemini = Boolean(process.env.GEMINI_API_KEY?.trim());

  if (!hasRunware && !hasOpenRouter && !hasGemini) {
    throw new AiConfigError(
      'No AI image API key is configured. Set RUNWARE_API_KEY, OPENROUTER_API_KEY, or GEMINI_API_KEY in backend/.env.',
      400,
    );
  }

  const aspectRatio = params.aspectRatio || '1:1';
  const requestedFormat: ImageOutputFormat = params.outputFormat || 'PNG';
  let activeProvider: ImageProvider = hasRunware
    ? 'runware'
    : hasOpenRouter
      ? 'openrouter'
      : 'gemini';
  let actualFormat: ImageOutputFormat = hasRunware ? requestedFormat : 'PNG';
  let usedModel: string | undefined;
  let costUsd = 0;
  let costIsEstimated = true;
  let imageBuffer: Buffer | undefined;
  const errors: string[] = [];

  if (hasRunware) {
    try {
      const res = await generateWithRunware(params.prompt, aspectRatio, requestedFormat, {
        allowText: params.allowText,
        fallbackTopic: params.fallbackTopic,
        referenceImages: params.referenceImages,
      });
      activeProvider = 'runware';
      actualFormat = requestedFormat;
      imageBuffer = res.buffer;
      usedModel = res.model;
      costUsd = res.costUsd;
      costIsEstimated = res.costIsEstimated;
    } catch (runwareErr) {
      const msg = runwareErr instanceof Error ? runwareErr.message : String(runwareErr);
      errors.push(`Runware: ${msg}`);
      console.warn('[image] Runware failed; attempting OpenRouter fallback:', msg);
    }
  }

  if (!imageBuffer && hasOpenRouter) {
    try {
      const res = await generateWithOpenRouterFallback(params.prompt, aspectRatio, {
        allowText: params.allowText,
        fallbackTopic: params.fallbackTopic,
        referenceImages: params.referenceImages,
      });
      activeProvider = 'openrouter';
      actualFormat = 'PNG';
      imageBuffer = res.buffer;
      usedModel = res.model;
      costUsd = res.costUsd;
      costIsEstimated = res.costIsEstimated;
    } catch (orErr) {
      const msg = orErr instanceof Error ? orErr.message : String(orErr);
      errors.push(`OpenRouter: ${msg}`);
      console.warn('[image] OpenRouter image fallback failed:', msg);
    }
  }

  if (!imageBuffer && hasGemini) {
    try {
      activeProvider = 'gemini';
      actualFormat = 'PNG';
      usedModel = process.env.GEMINI_IMAGE_MODEL || 'imagen-3.0-generate-002';
      const sanitizedGeminiPrompt = sanitizeImagePromptForDiffusion(params.prompt, {
        isProprietary: true,
        allowText: params.allowText,
        fallbackTopic: params.fallbackTopic,
      });
      imageBuffer = await generateWithGeminiImagen(sanitizedGeminiPrompt, aspectRatio);
      costUsd = 0.03;
      costIsEstimated = true;
    } catch (gemErr) {
      const msg = gemErr instanceof Error ? gemErr.message : String(gemErr);
      errors.push(`Gemini: ${msg}`);
    }
  }

  if (!imageBuffer) {
    throw new Error(errors.join(' | ') || 'All AI image generation providers failed');
  }

  const ext = actualFormat === 'JPG' ? 'jpg' : actualFormat === 'WEBP' ? 'webp' : 'png';
  const contentType =
    actualFormat === 'JPG'
      ? 'image/jpeg'
      : actualFormat === 'WEBP'
        ? 'image/webp'
        : 'image/png';
  const filename = `img-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
  const filePath =
    params.outputFilePath || path.join(UPLOADS_IMAGES_DIR, filename);

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, imageBuffer);

  if (params.outputFilePath) {
    return {
      filePath,
      publicUrl: '',
      provider: activeProvider,
      model: usedModel,
      costUsd,
      costIsEstimated,
    };
  }

  const stored = await uploadMediaToObjectStorage({
    filePath,
    buffer: imageBuffer,
    key: `images/${filename}`,
    contentType,
  });

  return {
    filePath: stored.filePath,
    publicUrl: stored.url,
    provider: activeProvider,
    model: usedModel,
    costUsd,
    costIsEstimated,
  };
}
