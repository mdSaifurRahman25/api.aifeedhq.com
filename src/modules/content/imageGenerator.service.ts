import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildLocalPublicUploadUrl,
  uploadMediaToObjectStorage,
} from '../../core/storage.js';
import { AiConfigError } from './textGenerator.service.js';

export type ImageProvider = 'runware' | 'gemini';
export type ImageAspectRatio = '1:1' | '9:16' | '16:9';

export interface GeneratedImageResult {
  filePath: string;
  publicUrl: string;
  provider: ImageProvider;
}

const UPLOADS_IMAGES_DIR = path.resolve(process.cwd(), 'uploads', 'images');

export function getAvailableImageProvider(): ImageProvider | null {
  if (process.env.RUNWARE_API_KEY) return 'runware';
  if (process.env.GEMINI_API_KEY) return 'gemini';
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

async function generateWithRunware(
  prompt: string,
  aspectRatio: ImageAspectRatio,
): Promise<Buffer> {
  const apiKey = process.env.RUNWARE_API_KEY!;
  const model = process.env.RUNWARE_MODEL || 'runware:101@1';
  const { width, height } = dimensionsForAspect(aspectRatio);

  const res = await fetch('https://api.runware.ai/v1', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify([
      {
        taskType: 'imageInference',
        taskUUID: crypto.randomUUID(),
        positivePrompt: prompt,
        model,
        width,
        height,
        numberResults: 1,
        outputType: 'URL',
        outputFormat: 'PNG',
      },
    ]),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Runware API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  const json = (await res.json()) as {
    data?: Array<{ imageURL?: string; imageBase64Data?: string }>;
    errors?: Array<{ message?: string }>;
  };

  if (json.errors && json.errors.length > 0) {
    throw new Error(`Runware error: ${json.errors[0]?.message || 'Unknown error'}`);
  }

  const item = json.data?.[0];
  if (item?.imageBase64Data) {
    return Buffer.from(item.imageBase64Data, 'base64');
  }
  if (!item?.imageURL) {
    throw new Error('Runware did not return an imageURL');
  }

  const imgRes = await fetch(item.imageURL);
  if (!imgRes.ok) {
    throw new Error(`Failed to download generated image (${imgRes.status})`);
  }
  return Buffer.from(await imgRes.arrayBuffer());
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
  const imageBuffer =
    provider === 'runware'
      ? await generateWithRunware(params.prompt, aspectRatio)
      : await generateWithGeminiImagen(params.prompt, aspectRatio);

  const filename = `img-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.png`;
  const filePath =
    params.outputFilePath || path.join(UPLOADS_IMAGES_DIR, filename);

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, imageBuffer);

  if (params.outputFilePath) {
    return {
      filePath,
      publicUrl: '',
      provider,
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
    provider,
  };
}
