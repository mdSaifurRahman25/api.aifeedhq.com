export const OPENROUTER_IMAGE_QUALITIES = ['auto', 'low', 'medium', 'high'] as const;
export type OpenRouterImageQuality = (typeof OPENROUTER_IMAGE_QUALITIES)[number];

import { safeFetchExternalUrl } from '../../core/urlSecurity.js';

export interface OpenRouterSourceImage {
  data: string;
  mimeType: string;
}

export interface OpenRouterImageResult {
  buffer: Buffer;
  mimeType: string;
  model: string;
  costUsd: number | null;
}

export class OpenRouterImageError extends Error {
  readonly statusCode: number | null;
  readonly skipRemainingModels: boolean;

  constructor(params: {
    message: string;
    statusCode: number | null;
    skipRemainingModels: boolean;
  }) {
    super(params.message);
    this.name = 'OpenRouterImageError';
    this.statusCode = params.statusCode;
    this.skipRemainingModels = params.skipRemainingModels;
  }
}

const OPENROUTER_IMAGES_ENDPOINT = 'https://openrouter.ai/api/v1/images';

function toBase64DataUrl(src: OpenRouterSourceImage): string {
  const trimmed = src.data.trim();
  if (trimmed.startsWith('data:image/')) return trimmed;
  return `data:${src.mimeType || 'image/png'};base64,${trimmed}`;
}

export async function parseSourceImagesForOpenRouter(
  rawRefs: string[],
): Promise<OpenRouterSourceImage[]> {
  const results: OpenRouterSourceImage[] = [];
  for (const ref of rawRefs.slice(0, 3)) {
    const trimmed = ref.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/s);
    if (match) {
      results.push({
        mimeType: match[1].toLowerCase(),
        data: match[2].replace(/\s+/g, ''),
      });
      continue;
    }
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const res = await safeFetchExternalUrl(trimmed, {
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) continue;
        const mimeType =
          (res.headers.get('content-type') || 'image/png').split(';')[0].trim() || 'image/png';
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > 0 && buf.byteLength <= 10 * 1024 * 1024) {
          results.push({ mimeType, data: buf.toString('base64') });
        }
      } catch {
        // Skip unreachable reference URL
      }
    }
  }
  return results;
}

function mapAspectRatioForOpenRouter(aspectRatio: string): string {
  if (aspectRatio === '1:1' || aspectRatio === '9:16' || aspectRatio === '16:9') {
    return aspectRatio;
  }
  if (aspectRatio === '4:5') return '4:5';
  if (aspectRatio === '2:3') return '2:3';
  return '1:1';
}

export async function requestOpenRouterImage(params: {
  model: string;
  prompt: string;
  aspectRatio: string;
  quality?: OpenRouterImageQuality;
  sourceImages?: OpenRouterSourceImage[];
  timeoutMs?: number;
}): Promise<OpenRouterImageResult> {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new OpenRouterImageError({
      message: 'OPENROUTER_API_KEY is not configured.',
      statusCode: null,
      skipRemainingModels: true,
    });
  }

  const body: Record<string, unknown> = {
    model: params.model,
    prompt: params.prompt,
    n: 1,
    aspect_ratio: mapAspectRatioForOpenRouter(params.aspectRatio),
    response_format: 'b64_json',
  };

  if (params.quality && params.quality !== 'auto') {
    body.quality = params.quality;
  }

  if (params.sourceImages && params.sourceImages.length > 0) {
    body.images = params.sourceImages.map(toBase64DataUrl);
  }

  const res = await fetch(OPENROUTER_IMAGES_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'HTTP-Referer': process.env.FRONTEND_URL?.trim() || 'https://app.aifeedhq.com',
      'X-Title': 'AIFeedHQ',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(params.timeoutMs ?? 50_000),
  });

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }

  if (!res.ok) {
    const errObj = parsed.error as { message?: string } | undefined;
    const message =
      errObj?.message || text.slice(0, 300) || `OpenRouter error (${res.status})`;
    throw new OpenRouterImageError({
      message: `OpenRouter [${params.model}] (${res.status}): ${message}`,
      statusCode: res.status,
      skipRemainingModels: res.status === 401 || res.status === 402 || res.status === 403,
    });
  }

  const dataArr = Array.isArray(parsed.data)
    ? (parsed.data as Array<{ b64_json?: string; url?: string }>)
    : [];
  const first = dataArr[0];
  const usageObj = parsed.usage as { cost?: number } | undefined;
  const costUsd =
    typeof usageObj?.cost === 'number' && Number.isFinite(usageObj.cost) && usageObj.cost >= 0
      ? usageObj.cost
      : null;

  if (first?.b64_json) {
    const cleaned = first.b64_json.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
    return {
      buffer: Buffer.from(cleaned, 'base64'),
      mimeType: 'image/png',
      model: params.model,
      costUsd,
    };
  }

  if (first?.url) {
    const imgRes = await fetch(first.url, { signal: AbortSignal.timeout(30_000) });
    if (!imgRes.ok) {
      throw new OpenRouterImageError({
        message: `Failed to download OpenRouter image (${imgRes.status})`,
        statusCode: imgRes.status,
        skipRemainingModels: false,
      });
    }
    const mimeType =
      (imgRes.headers.get('content-type') || 'image/png').split(';')[0].trim() || 'image/png';
    return {
      buffer: Buffer.from(await imgRes.arrayBuffer()),
      mimeType,
      model: params.model,
      costUsd,
    };
  }

  throw new OpenRouterImageError({
    message: `OpenRouter [${params.model}] returned no image payload`,
    statusCode: 502,
    skipRemainingModels: false,
  });
}
