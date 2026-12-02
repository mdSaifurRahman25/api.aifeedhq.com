import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildLocalPublicUploadUrl,
  uploadMediaToObjectStorage,
} from '../../core/storage.js';
import {
  estimateCostForImageModel,
  getActiveRunwareModels,
} from '../admin/platformSettings.service.js';
import { AiConfigError } from './textGenerator.service.js';

export type ImageProvider = 'runware' | 'gemini';
export type ImageAspectRatio = '1:1' | '9:16' | '16:9';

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
 * Balanced low-cost + high-quality Runware AIR model chain:
 * 1) runware:100@1 — FLUX.1 [schnell] (ultra-low cost, 4 steps, crisp social visuals)
 * 2) runware:101@1 — FLUX.1 [dev] (low cost, high fidelity & typography)
 * 3) runware:97@2  — HiDream-I1 Dev (independent 17B fallback architecture)
 */
export const DEFAULT_RUNWARE_MODELS: readonly RunwareModelConfig[] = [
  { id: 'runware:100@1', label: 'FLUX.1 Schnell', steps: 4, CFGScale: 1 },
  { id: 'runware:101@1', label: 'FLUX.1 Dev', steps: 20, CFGScale: 3.5 },
  { id: 'runware:97@2', label: 'HiDream-I1 Dev', steps: 20, CFGScale: 5 },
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
  if (process.env.GEMINI_API_KEY?.trim()) return 'gemini';
  return null;
}

function dimensionsForAspect(aspectRatio: ImageAspectRatio): {
  width: number;
  height: number;
} {
  if (aspectRatio === '9:16') return { width: 768, height: 1344 };
  if (aspectRatio === '16:9') return { width: 1344, height: 768 };
  return { width: 1024, height: 1024 };
}

/**
 * Strips non-Latin scripts (such as Bengali/Devanagari/Arabic) that diffusion models
 * render as unreadable gibberish, and enforces a clean, text-free visual composition.
 */
export function sanitizeImagePromptForDiffusion(rawPrompt: string): string {
  const cleaned = rawPrompt
    .replace(/[\u0980-\u09FF\u0900-\u097F\u0600-\u06FF\u4E00-\u9FFF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const base =
    cleaned.length >= 10
      ? cleaned
      : 'Clean modern editorial photography and minimal 3D visual composition, soft studio lighting, crisp focus';

  if (/\bno text\b/i.test(base) && /\bno letters\b/i.test(base)) {
    return base;
  }

  return `${base}, purely visual scene, strictly no text, no words, no letters, no numbers, no tables, no charts, no watermark`;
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
}): Promise<{ buffer: Buffer; costUsd: number; costIsEstimated: boolean }> {
  const defaults = MODEL_DEFAULTS_BY_ID.get(params.model);
  const effectiveSteps = params.steps ?? defaults?.steps;
  const effectiveCfgScale = params.cfgScale ?? defaults?.CFGScale;
  const safePrompt = sanitizeImagePromptForDiffusion(params.prompt);
  const taskPayload: Record<string, unknown> = {
    taskType: 'imageInference',
    taskUUID: crypto.randomUUID(),
    positivePrompt: safePrompt,
    model: params.model,
    width: params.width,
    height: params.height,
    numberResults: 1,
    outputType: 'URL',
    outputFormat: 'PNG',
    includeCost: true,
  };

  if (typeof effectiveSteps === 'number') {
    taskPayload.steps = effectiveSteps;
  }
  if (typeof effectiveCfgScale === 'number') {
    taskPayload.CFGScale = effectiveCfgScale;
    if (effectiveCfgScale > 1) {
      taskPayload.negativePrompt =
        'text, words, letters, typography, numbers, table, chart, infographic labels, watermark, logo, garbled script';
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
): Promise<{
  buffer: Buffer;
  model: string;
  costUsd: number;
  costIsEstimated: boolean;
}> {
  const apiKey = process.env.RUNWARE_API_KEY!.trim();
  const { width, height } = dimensionsForAspect(aspectRatio);
  const configuredModels = await getActiveRunwareModels();
  const failures: string[] = [];

  for (const modelCfg of configuredModels) {
    try {
      const res = await callSingleRunwareModel({
        apiKey,
        model: modelCfg.id,
        steps: modelCfg.steps,
        cfgScale: modelCfg.cfgScale,
        estimatedCostUsd: modelCfg.estimatedCostPerImageUsd,
        prompt,
        width,
        height,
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

async function generateWithGeminiImagen(
  prompt: string,
  aspectRatio: ImageAspectRatio,
): Promise<Buffer> {
  const apiKey = process.env.GEMINI_API_KEY!;
  const model = process.env.GEMINI_IMAGE_MODEL || 'imagen-3.0-generate-002';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:predict?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      instances: [{ prompt }],
      parameters: {
        sampleCount: 1,
        aspectRatio,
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
 * Generates an image via Runware or Gemini Imagen and saves it to disk
 * (plus Cloudflare R2 / S3 object storage when configured).
 */
export async function generateImage(params: {
  prompt: string;
  aspectRatio?: ImageAspectRatio;
  outputFilePath?: string;
}): Promise<GeneratedImageResult> {
  const provider = getAvailableImageProvider();
  if (!provider) {
    throw new AiConfigError(
      'No AI image API key is configured. Set RUNWARE_API_KEY or GEMINI_API_KEY in backend/.env.',
      400,
    );
  }

  const aspectRatio = params.aspectRatio || '1:1';
  let activeProvider: ImageProvider = provider;
  let usedModel: string | undefined;
  let costUsd = 0;
  let costIsEstimated = true;
  let imageBuffer: Buffer;

  if (provider === 'runware') {
    try {
      const res = await generateWithRunware(params.prompt, aspectRatio);
      imageBuffer = res.buffer;
      usedModel = res.model;
      costUsd = res.costUsd;
      costIsEstimated = res.costIsEstimated;
    } catch (runwareErr) {
      if (process.env.GEMINI_API_KEY?.trim()) {
        console.warn('[image] Runware failed; falling back to Gemini Imagen');
        activeProvider = 'gemini';
        usedModel = process.env.GEMINI_IMAGE_MODEL || 'imagen-3.0-generate-002';
        imageBuffer = await generateWithGeminiImagen(params.prompt, aspectRatio);
        costUsd = 0.03;
        costIsEstimated = true;
      } else {
        throw runwareErr;
      }
    }
  } else {
    usedModel = process.env.GEMINI_IMAGE_MODEL || 'imagen-3.0-generate-002';
    imageBuffer = await generateWithGeminiImagen(params.prompt, aspectRatio);
    costUsd = 0.03;
    costIsEstimated = true;
  }

  const filename = `img-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.png`;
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
    contentType: 'image/png',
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
