import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { AppError } from '../../core/errors.js';
import { PlatformRole } from '../../core/userLookup.js';
import { PostLog } from '../posts/posts.model.js';
import { AuditLog } from './auditLog.model.js';
import {
  IImageModelConfig,
  ITextModelConfig,
  ICreditPricingConfig,
  OpenRouterImageQualitySetting,
  PlatformSettings,
  TtsProviderSetting,
} from './platformSettings.model.js';
import {
  getPerUserPnlAndTelemetry,
  TelemetryJobRow,
  TenantPnlRow,
} from './costTelemetry.service.js';

const SETTINGS_KEY = 'ai_models';
const CACHE_TTL_MS = 10_000;

export interface TtsVoicePreset {
  id: string;
  provider: TtsProviderSetting;
  label: string;
  gender: 'Male' | 'Female' | 'Custom';
  locale: string;
  notes: string;
}

export interface ImageModelPreset {
  id: string;
  label: string;
  tier: string;
  notes: string;
  steps?: number;
  cfgScale?: number;
  estimatedCostPerImageUsd: number;
  estimatedCostPerReelUsd: number;
}

export interface AiPlatformSettingsView {
  source: 'database' | 'defaults';
  imageModels: IImageModelConfig[];
  openRouterImageFallbackEnabled: boolean;
  openRouterImageModels: IImageModelConfig[];
  openRouterImageQuality: OpenRouterImageQualitySetting;
  openRouterImagePresets: ImageModelPreset[];
  openRouterApiKeyConfigured: boolean;
  runwareApiKeyConfigured: boolean;
  textModels: ITextModelConfig[];
  imagePresets: ImageModelPreset[];
  bengaliOverlayFont: string;
  englishOverlayFont: string;
  ttsProvider: TtsProviderSetting;
  ttsEdgeVoice: string;
  ttsKokoroVoice: string;
  ttsElevenLabsVoiceId: string;
  ttsElevenLabsModelId: string;
  ttsZeoToolVoiceId: string;
  ttsZeoToolModelId: string;
  kokoroAvailable: boolean;
  elevenLabsApiKeyConfigured: boolean;
  zeoToolApiKeyConfigured: boolean;
  ttsPresets: TtsVoicePreset[];
  publishedVideoRetentionHours: number;
  publishedMediaRetentionDays: number;
  failedMediaRetentionDays: number;
  globalTextBrain: string;
  globalImageBrain: string;
  telegramVerificationForFreeCredits: boolean;
  affiliateDefaultCommissionPercent: number;
  creditPricing: ICreditPricingConfig;
  updatedAt: string | null;
  updatedByUserId: string;
}

export const DEFAULT_GLOBAL_TEXT_BRAIN = [
  '=== GLOBAL TEXT & THREAD HOOK STRUCTURE ===',
  'Write every Text post and Image post caption + follow-up comment thread tailored strictly to the Post_Topic and Client Workspace AI Brain (Client Workspace AI Brain rules always override and are never overwritten):',
  '',
  '1. MAIN CAPTION = PUNCHY HOOK + VERSATILE COMMENT BRIDGE (40–95 WORDS MAX):',
  '   - NEVER dump the entire article or all steps inside the main caption.',
  '   - Start Line 1 with a bold, thumb-stopping hook headline specific to the Post_Topic, followed by a blank line.',
  '   - Write 1–3 crisp setup lines that spark curiosity, urgency, or relatability, then lead readers naturally into the comments below.',
  '   - ROTATE HOOK-TO-COMMENT ANGLES NATURALLY (NEVER repeat the same generic phrase like "বিস্তারিত কমেন্টে" or "Check comments for details" on every post):',
  '     • Mistake / Warning Hook: Point out the #1 costly trap most beginners fall into, and reveal the step-by-step fix inside the thread below.',
  '     • Numbered Blueprint Hook: Promise the exact roadmap/steps (e.g., step-by-step breakdown in sequence below).',
  '     • Myth vs Reality Hook: Challenge a popular misconception in one sharp line, then prove what actually works across the comments below.',
  '     • Resource / Tool Vault Hook: Highlight a curated shortlist of tools, templates, or channels, and drop each item one-by-one in the comments.',
  '     • Mini Case Study Hook: Open with a concrete real-world result or turning point, then break down the exact actions taken in Comments 1–N.',
  '     • Diagnostic / Red-Flag Hook: Ask if the reader is facing a specific bottleneck, and lay out the diagnostic checklist step-by-step below.',
  '     • Side-by-Side Comparison Hook: Frame a common dilemma (low budget vs fast scale, or A vs B), and unpack each breakdown in the thread.',
  '   - Leave a blank line and end the main caption with 3–5 concise, topic-relevant hashtags.',
  '',
  '2. FOLLOW-UP THREAD COMMENTS (2 TO 6 VALUE-PACKED COMMENTS):',
  '   - Deliver the real depth inside `followUpComments` (matching the requested count between 2 and 6).',
  '   - Each comment must cover ONE clear, distinct point in sequential order (e.g., `১. [Short Title]` / `1. [Short Title]`), followed by 2–4 actionable, specific lines with real examples—never vague filler.',
  '   - Ensure smooth narrative flow from Comment #1 through the final comment, staying 100% locked to the Client Workspace AI Brain language and niche.',
  '',
  '3. CLEAN PLAIN TEXT FORMATTING:',
  '   - Output social-ready plain text inside both `caption` and `followUpComments` — NEVER use Markdown **bold**, *italics*, ### headings, __underscores__, or raw \\n codes. Use clean line breaks, numbered steps (১., ২., ৩. or 1., 2., 3.), and restrained Unicode cues (•, ✅, 👇).',
].join('\n');

export const DEFAULT_GLOBAL_IMAGE_BRAIN = [
  '=== HIGH-IMPACT SOCIAL VISUAL ART DIRECTION ===',
  'Design every `imagePrompt` and `scenes[].visualPrompt` as a thumb-stopping, high-contrast social feed or Reel visual tailored to the Post_Topic and Client Workspace AI Brain:',
  '',
  '- HERO SUBJECT & STORYTELLING EMOTION: Center the frame on one unmistakable focal subject — prioritize expressive human emotion, real-life relatable Bangladeshi working professionals/families, or dramatic physical action/objects directly tied to the Post_Topic (avoid boring empty wooden desks or generic calm flat-lays).',
  '- CLIENT AUDIENCE & BRAND FIT: Follow the Client Workspace AI Brain first for brand identity, niche tone, wardrobe, currency, and audience context.',
  '- VISUAL HOOK SYNERGY (IMAGE POSTS): Treat the visual and short cover `headline` (4–8 curiosity-sparking words) as a thumb-stopping scroll stopper that naturally motivates viewers to read the hook caption and open the step-by-step comment thread below.',
  '- NO UNSOLICITED WOMEN: Do NOT randomly depict women or girls unless explicitly requested in the Post_Topic, Additional Instructions, or Client Workspace AI Brain (explicit user requests always take priority). Otherwise depict men, fathers, male professionals, cropped neutral hands, or strong symbolic objects.',
  '- STRICTLY NO PIG OR PIGGY-BANK IMAGERY: NEVER depict pigs, hogs, piglets, swine, or pig-shaped piggy-bank icons/props. For savings or education-fund visuals, ALWAYS depict clear glass coin jars, gold coins, safe boxes, books, graduation caps, or banking visuals instead.',
  '- DRAMATIC LIGHTING & COLOR PUNCH: Use vivid saturated colors, bold light-to-shadow contrast, directional studio or golden rim lighting, and crisp DSLR shallow depth of field (35mm/85mm editorial look) so visuals stand out vividly at small mobile sizes.',
  '- VIDEO SCENE VARIETY (Carousel / Reel / Long_Video): Keep a cohesive color mood across slides while varying shot scale (dramatic hero close-up -> real-life action medium shot -> vivid payoff/solution scene).',
  '- NO GARBLED GLYPHS OR WATERMARKS: Never ask for Bengali/non-Latin text or random tiny labels inside AI pixels unless explicitly creating an English graphic accent.',
].join('\n');

const LEGACY_84_ARCHETYPE_MARKER = '=== BATCH 1: VISUAL ARCHETYPE LIBRARY';

function isKokoroModelFilesPresent(): boolean {
  const cacheRoot = path.join(os.homedir(), '.cache', 'hyperframes', 'tts');
  const modelPath = process.env.KOKORO_MODEL_PATH?.trim() || path.join(cacheRoot, 'models', 'kokoro-v1.0.onnx');
  const voicesPath = process.env.KOKORO_VOICES_PATH?.trim() || path.join(cacheRoot, 'voices', 'voices-v1.0.bin');
  return existsSync(modelPath) && existsSync(voicesPath);
}

export const TTS_VOICE_PRESETS: readonly TtsVoicePreset[] = [
  {
    id: 'bn-BD-PradeepNeural',
    provider: 'edge-tts',
    label: 'Pradeep (Bangladeshi Male · Free)',
    gender: 'Male',
    locale: 'bn-BD',
    notes: 'Edge TTS Dhaka Bangladeshi male voice ($0.00). Steady, clear tone for Reels.',
  },
  {
    id: 'bn-BD-NabanitaNeural',
    provider: 'edge-tts',
    label: 'Nabanita (Bangladeshi Female · Free)',
    gender: 'Female',
    locale: 'bn-BD',
    notes: 'Edge TTS Dhaka Bangladeshi female voice ($0.00). Warm conversational narration.',
  },
  {
    id: 'af_heart',
    provider: 'kokoro',
    label: 'Kokoro-82M · Heart (English · Free)',
    gender: 'Female',
    locale: 'en-US / Multi',
    notes: 'Zero-cost local Kokoro-82M neural TTS ($0.00) for English & supported languages (auto-routes Bengali to Edge-TTS).',
  },
  {
    id: 'am_michael',
    provider: 'kokoro',
    label: 'Kokoro-82M · Michael (English Male · Free)',
    gender: 'Male',
    locale: 'en-US / Multi',
    notes: 'Crisp documentary-style English male voice powered locally by Kokoro-82M ONNX ($0.00).',
  },
  {
    id: 'zeotool-custom',
    provider: 'zeotool',
    label: 'ZeoTool Studio (ElevenLabs V4 · Clone)',
    gender: 'Custom',
    locale: 'bn / 70+',
    notes: 'Low-cost ElevenLabs V4/V3 voices & client Bengali voice clones via ZEOTOOL_API_KEY.',
  },
  {
    id: 'elevenlabs-custom',
    provider: 'elevenlabs',
    label: 'ElevenLabs Direct (Voice Clone · Pro)',
    gender: 'Custom',
    locale: 'bn / 70+',
    notes: 'Flagship ElevenLabs neural & voice cloning engine (ELEVENLABS_API_KEY).',
  },
];

export const IMAGE_PRESET_CATALOG: readonly ImageModelPreset[] = [
  {
    id: 'bytedance:seedream@5.5',
    label: 'Seedream 5.5 (Active #1 · Balanced Quality)',
    tier: 'Primary #1',
    notes: 'Clean graphics, cohesive color & fast studio renders (~$0.020/img).',
    estimatedCostPerImageUsd: 0.02,
    estimatedCostPerReelUsd: 0.08,
  },
  {
    id: 'meta:muse@image',
    label: 'Meta Muse Image (Sharp Scene & Composition)',
    tier: 'Tier #2',
    notes: 'High prompt-adherence lifestyle & brand visuals at low cost (~$0.010/img).',
    estimatedCostPerImageUsd: 0.01,
    estimatedCostPerReelUsd: 0.04,
  },
  {
    id: 'openai:gpt-image@2',
    label: 'OpenAI GPT Image 2 (Rich Context & Story)',
    tier: 'Tier #3',
    notes: 'Strong real-world context, emotion & concept understanding (~$0.040/img).',
    estimatedCostPerImageUsd: 0.04,
    estimatedCostPerReelUsd: 0.16,
  },
  {
    id: 'google:4@3',
    label: 'Google Gemini 3.1 Flash Image (Flagship Photoreal)',
    tier: 'Tier #4 (Pro)',
    notes: 'Top-tier Nano Banana 2 photorealism & complex visual precision; higher cost (~$0.067/img).',
    estimatedCostPerImageUsd: 0.067,
    estimatedCostPerReelUsd: 0.268,
  },
];

const DEFAULT_ACTIVE_IMAGE_IDS = [
  'bytedance:seedream@5.5',
  'meta:muse@image',
  'openai:gpt-image@2',
  'google:4@3',
] as const;

const PRESET_CATALOG_MAP = new Map(IMAGE_PRESET_CATALOG.map((m) => [m.id, m]));

const BUILTIN_IMAGE_PRESETS: readonly IImageModelConfig[] = DEFAULT_ACTIVE_IMAGE_IDS.map((id) => {
  const p = PRESET_CATALOG_MAP.get(id)!;
  return {
    id: p.id,
    label: p.label,
    ...(typeof p.steps === 'number' ? { steps: p.steps } : {}),
    ...(typeof p.cfgScale === 'number' ? { cfgScale: p.cfgScale } : {}),
    estimatedCostPerImageUsd: p.estimatedCostPerImageUsd,
    enabled: true,
  };
});

export function estimateCostForImageModel(modelId: string): number {
  const preset = PRESET_CATALOG_MAP.get(modelId.trim());
  if (preset) return preset.estimatedCostPerImageUsd;
  return 0.02;
}

const BUILTIN_TEXT_PRESETS: readonly ITextModelConfig[] = [
  {
    id: 'google/gemini-2.5-flash-lite',
    label: 'Gemini 2.5 Flash Lite',
    enabled: true,
  },
  {
    id: 'google/gemini-3-flash-preview',
    label: 'Gemini 3 Flash Preview',
    enabled: true,
  },
  {
    id: 'openai/gpt-4o-mini',
    label: 'GPT-4o Mini',
    enabled: true,
  },
  {
    id: 'deepseek/deepseek-chat',
    label: 'DeepSeek Chat',
    enabled: true,
  },
];

const PRESET_IMAGE_MAP = new Map(IMAGE_PRESET_CATALOG.map((m) => [m.id, m]));
const PRESET_TEXT_MAP = new Map(BUILTIN_TEXT_PRESETS.map((m) => [m.id, m]));

let cachedSettings: { data: AiPlatformSettingsView; expiresAt: number } | null = null;

export function invalidateAiPlatformSettingsCache(): void {
  cachedSettings = null;
}

export function getEnvDefaultImageModels(): IImageModelConfig[] {
  const configuredPrimary = process.env.RUNWARE_MODEL?.trim() || '';
  const configuredFallbacks = (process.env.RUNWARE_FALLBACK_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const orderedIds = [
    ...(configuredPrimary ? [configuredPrimary] : []),
    ...configuredFallbacks,
    ...BUILTIN_IMAGE_PRESETS.map((m) => m.id),
  ].filter((id, idx, arr) => Boolean(id) && arr.indexOf(id) === idx);

  return orderedIds.map((id) => {
    const preset = PRESET_IMAGE_MAP.get(id);
    return preset
      ? {
          id: preset.id,
          label: preset.label,
          ...(typeof preset.steps === 'number' ? { steps: preset.steps } : {}),
          ...(typeof preset.cfgScale === 'number' ? { cfgScale: preset.cfgScale } : {}),
          estimatedCostPerImageUsd: preset.estimatedCostPerImageUsd,
          enabled: true,
        }
      : { id, label: id, estimatedCostPerImageUsd: 0.008, enabled: true };
  });
}

export function getEnvDefaultTextModels(): ITextModelConfig[] {
  const configuredPrimary = process.env.OPENROUTER_MODEL?.trim() || '';
  const orderedIds = [
    ...(configuredPrimary ? [configuredPrimary] : []),
    ...BUILTIN_TEXT_PRESETS.map((m) => m.id),
  ].filter((id, idx, arr) => Boolean(id) && arr.indexOf(id) === idx);

  return orderedIds.map((id) => {
    const preset = PRESET_TEXT_MAP.get(id);
    return preset ? { ...preset } : { id, label: id, enabled: true };
  });
}

function resolveDefaultEdgeVoice(): string {
  return process.env.EDGE_TTS_VOICE?.trim() || 'bn-BD-PradeepNeural';
}

function clampRetentionDays(raw: unknown, fallback: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(365, Math.max(1, Math.round(num)));
}

function clampRetentionHours(raw: unknown, fallback: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(8760, Math.max(1, Math.round(num)));
}

function resolveDefaultPublishedVideoRetentionHours(): number {
  return clampRetentionHours(process.env.PUBLISHED_VIDEO_RETENTION_HOURS, 24);
}

function resolveDefaultPublishedRetentionDays(): number {
  return clampRetentionDays(process.env.PUBLISHED_MEDIA_RETENTION_DAYS, 7);
}

function resolveDefaultFailedRetentionDays(): number {
  return clampRetentionDays(process.env.FAILED_MEDIA_RETENTION_DAYS, 7);
}

function resolveDefaultGlobalTextBrain(): string {
  return process.env.GLOBAL_TEXT_BRAIN?.trim() || DEFAULT_GLOBAL_TEXT_BRAIN;
}

function resolveDefaultGlobalImageBrain(): string {
  return process.env.GLOBAL_IMAGE_BRAIN?.trim() || DEFAULT_GLOBAL_IMAGE_BRAIN;
}

export const OPENROUTER_IMAGE_PRESET_CATALOG: readonly ImageModelPreset[] = [
  {
    id: 'google/gemini-2.5-flash-image',
    label: 'Google Gemini 2.5 Flash Image (OpenRouter Fallback #1)',
    tier: 'Fallback #1',
    notes: 'Fast multimodal image generation & reference editing via OpenRouter (~$0.039/img).',
    estimatedCostPerImageUsd: 0.039,
    estimatedCostPerReelUsd: 0.156,
  },
  {
    id: 'openai/gpt-image-1.5',
    label: 'OpenAI GPT Image 1.5 (OpenRouter Fallback #2)',
    tier: 'Fallback #2',
    notes: 'Rich prompt adherence & reference preservation via OpenRouter (~$0.045/img).',
    estimatedCostPerImageUsd: 0.045,
    estimatedCostPerReelUsd: 0.18,
  },
  {
    id: 'google/gemini-3.1-flash-image-preview',
    label: 'Google Gemini 3.1 Flash Image (OpenRouter Flagship)',
    tier: 'Fallback #3',
    notes: 'High photorealism & complex layouts via OpenRouter (~$0.067/img).',
    estimatedCostPerImageUsd: 0.067,
    estimatedCostPerReelUsd: 0.268,
  },
];

const DEFAULT_CREDIT_PRICING: ICreditPricingConfig = {
  imageGenerate: 1,
  carouselPerSlide: 1,
  reel2dBase: 1,
  reelPaidVoiceExtra: 1,
  longVideoBase: 2,
  longVideoPaidVoicePerMin: 1,
  signupBonusFreeCredits: 5,
};

export function getEnvDefaultOpenRouterImageModels(): IImageModelConfig[] {
  const configured = (process.env.OPENROUTER_IMAGE_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const orderedIds = [
    ...configured,
    ...OPENROUTER_IMAGE_PRESET_CATALOG.map((m) => m.id),
  ].filter((id, idx, arr) => Boolean(id) && arr.indexOf(id) === idx);

  return orderedIds.map((id) => {
    const preset = OPENROUTER_IMAGE_PRESET_CATALOG.find((p) => p.id === id);
    return {
      id,
      label: preset?.label || id,
      estimatedCostPerImageUsd: preset?.estimatedCostPerImageUsd ?? 0.04,
      enabled: true,
    };
  });
}

function buildDefaultSettingsView(): AiPlatformSettingsView {
  return {
    source: 'defaults',
    imageModels: getEnvDefaultImageModels(),
    openRouterImageFallbackEnabled: true,
    openRouterImageModels: getEnvDefaultOpenRouterImageModels(),
    openRouterImageQuality: 'medium',
    openRouterImagePresets: [...OPENROUTER_IMAGE_PRESET_CATALOG],
    openRouterApiKeyConfigured: Boolean(process.env.OPENROUTER_API_KEY?.trim()),
    runwareApiKeyConfigured: Boolean(process.env.RUNWARE_API_KEY?.trim()),
    textModels: getEnvDefaultTextModels(),
    imagePresets: [...IMAGE_PRESET_CATALOG],
    bengaliOverlayFont: process.env.BENGALI_OVERLAY_FONT?.trim() || '',
    englishOverlayFont: process.env.ENGLISH_OVERLAY_FONT?.trim() || '',
    ttsProvider: 'edge-tts',
    ttsEdgeVoice: resolveDefaultEdgeVoice(),
    ttsKokoroVoice: process.env.KOKORO_VOICE?.trim() || 'af_heart',
    ttsElevenLabsVoiceId: process.env.ELEVENLABS_VOICE_ID?.trim() || '',
    ttsElevenLabsModelId: process.env.ELEVENLABS_MODEL_ID?.trim() || 'eleven_v3',
    ttsZeoToolVoiceId: process.env.ZEOTOOL_VOICE_ID?.trim() || '',
    ttsZeoToolModelId: process.env.ZEOTOOL_TTS_MODEL?.trim() || 'eleven_v4',
    kokoroAvailable: isKokoroModelFilesPresent(),
    elevenLabsApiKeyConfigured: Boolean(process.env.ELEVENLABS_API_KEY?.trim()),
    zeoToolApiKeyConfigured: Boolean(process.env.ZEOTOOL_API_KEY?.trim()),
    ttsPresets: [...TTS_VOICE_PRESETS],
    publishedVideoRetentionHours: resolveDefaultPublishedVideoRetentionHours(),
    publishedMediaRetentionDays: resolveDefaultPublishedRetentionDays(),
    failedMediaRetentionDays: resolveDefaultFailedRetentionDays(),
    globalTextBrain: resolveDefaultGlobalTextBrain(),
    globalImageBrain: resolveDefaultGlobalImageBrain(),
    telegramVerificationForFreeCredits: true,
    affiliateDefaultCommissionPercent: 10,
    creditPricing: { ...DEFAULT_CREDIT_PRICING },
    updatedAt: null,
    updatedByUserId: '',
  };
}

/**
 * Loads active platform AI settings (cached 10s across requests; falls back safely to env defaults).
 */
export async function getEffectiveAiPlatformSettings(options?: {
  bypassCache?: boolean;
}): Promise<AiPlatformSettingsView> {
  if (!options?.bypassCache && cachedSettings && Date.now() < cachedSettings.expiresAt) {
    return cachedSettings.data;
  }

  if (mongoose.connection.readyState !== 1) {
    return buildDefaultSettingsView();
  }

  try {
    const doc = await PlatformSettings.findOne({ key: SETTINGS_KEY }).lean();
    if (!doc) {
      // Never stale-cache env-based defaults so env overrides take effect immediately.
      return buildDefaultSettingsView();
    }

    const rawPricing = doc.creditPricing as Partial<ICreditPricingConfig> | undefined;
    const view: AiPlatformSettingsView = {
      source: 'database',
      imageModels:
        Array.isArray(doc.imageModels) && doc.imageModels.length > 0
          ? doc.imageModels.map((m) => ({
              id: m.id,
              label: m.label || m.id,
              ...(typeof m.steps === 'number' ? { steps: m.steps } : {}),
              ...(typeof m.cfgScale === 'number' ? { cfgScale: m.cfgScale } : {}),
              estimatedCostPerImageUsd:
                typeof m.estimatedCostPerImageUsd === 'number'
                  ? m.estimatedCostPerImageUsd
                  : estimateCostForImageModel(m.id),
              enabled: m.enabled !== false,
            }))
          : getEnvDefaultImageModels(),
      openRouterImageFallbackEnabled: doc.openRouterImageFallbackEnabled !== false,
      openRouterImageModels:
        Array.isArray(doc.openRouterImageModels) && doc.openRouterImageModels.length > 0
          ? doc.openRouterImageModels.map((m) => ({
              id: m.id,
              label: m.label || m.id,
              estimatedCostPerImageUsd:
                typeof m.estimatedCostPerImageUsd === 'number'
                  ? m.estimatedCostPerImageUsd
                  : 0.04,
              enabled: m.enabled !== false,
            }))
          : getEnvDefaultOpenRouterImageModels(),
      openRouterImageQuality:
        doc.openRouterImageQuality === 'auto' ||
        doc.openRouterImageQuality === 'low' ||
        doc.openRouterImageQuality === 'high'
          ? doc.openRouterImageQuality
          : 'medium',
      openRouterImagePresets: [...OPENROUTER_IMAGE_PRESET_CATALOG],
      openRouterApiKeyConfigured: Boolean(process.env.OPENROUTER_API_KEY?.trim()),
      runwareApiKeyConfigured: Boolean(process.env.RUNWARE_API_KEY?.trim()),
      textModels:
        Array.isArray(doc.textModels) && doc.textModels.length > 0
          ? doc.textModels.map((m) => ({
              id: m.id,
              label: m.label || m.id,
              enabled: m.enabled !== false,
            }))
          : getEnvDefaultTextModels(),
      imagePresets: [...IMAGE_PRESET_CATALOG],
      bengaliOverlayFont:
        typeof doc.bengaliOverlayFont === 'string' &&
        doc.bengaliOverlayFont.trim() !== 'Hind Siliguri'
          ? doc.bengaliOverlayFont.trim()
          : process.env.BENGALI_OVERLAY_FONT?.trim() || '',
      englishOverlayFont:
        typeof doc.englishOverlayFont === 'string'
          ? doc.englishOverlayFont.trim()
          : process.env.ENGLISH_OVERLAY_FONT?.trim() || '',
      ttsProvider:
        doc.ttsProvider === 'elevenlabs' ||
        doc.ttsProvider === 'kokoro' ||
        doc.ttsProvider === 'zeotool'
          ? doc.ttsProvider
          : 'edge-tts',
      ttsEdgeVoice: doc.ttsEdgeVoice?.trim() || resolveDefaultEdgeVoice(),
      ttsKokoroVoice:
        typeof doc.ttsKokoroVoice === 'string' && doc.ttsKokoroVoice.trim()
          ? doc.ttsKokoroVoice.trim()
          : process.env.KOKORO_VOICE?.trim() || 'af_heart',
      ttsElevenLabsVoiceId:
        typeof doc.ttsElevenLabsVoiceId === 'string'
          ? doc.ttsElevenLabsVoiceId.trim()
          : process.env.ELEVENLABS_VOICE_ID?.trim() || '',
      ttsElevenLabsModelId:
        doc.ttsElevenLabsModelId?.trim() ||
        process.env.ELEVENLABS_MODEL_ID?.trim() ||
        'eleven_v3',
      ttsZeoToolVoiceId:
        typeof doc.ttsZeoToolVoiceId === 'string'
          ? doc.ttsZeoToolVoiceId.trim()
          : process.env.ZEOTOOL_VOICE_ID?.trim() || '',
      ttsZeoToolModelId:
        doc.ttsZeoToolModelId?.trim() ||
        process.env.ZEOTOOL_TTS_MODEL?.trim() ||
        'eleven_v4',
      kokoroAvailable: isKokoroModelFilesPresent(),
      elevenLabsApiKeyConfigured: Boolean(process.env.ELEVENLABS_API_KEY?.trim()),
      zeoToolApiKeyConfigured: Boolean(process.env.ZEOTOOL_API_KEY?.trim()),
      ttsPresets: [...TTS_VOICE_PRESETS],
      publishedVideoRetentionHours:
        typeof doc.publishedVideoRetentionHours === 'number'
          ? clampRetentionHours(
              doc.publishedVideoRetentionHours,
              resolveDefaultPublishedVideoRetentionHours(),
            )
          : resolveDefaultPublishedVideoRetentionHours(),
      publishedMediaRetentionDays:
        typeof doc.publishedMediaRetentionDays === 'number'
          ? clampRetentionDays(doc.publishedMediaRetentionDays, resolveDefaultPublishedRetentionDays())
          : resolveDefaultPublishedRetentionDays(),
      failedMediaRetentionDays:
        typeof doc.failedMediaRetentionDays === 'number'
          ? clampRetentionDays(doc.failedMediaRetentionDays, resolveDefaultFailedRetentionDays())
          : resolveDefaultFailedRetentionDays(),
      globalTextBrain:
        typeof doc.globalTextBrain === 'string' && doc.globalTextBrain.trim().length > 0
          ? doc.globalTextBrain.trim()
          : resolveDefaultGlobalTextBrain(),
      globalImageBrain:
        typeof doc.globalImageBrain === 'string' &&
        doc.globalImageBrain.trim().length > 0 &&
        !doc.globalImageBrain.includes(LEGACY_84_ARCHETYPE_MARKER)
          ? doc.globalImageBrain.trim()
          : resolveDefaultGlobalImageBrain(),
      telegramVerificationForFreeCredits: doc.telegramVerificationForFreeCredits !== false,
      affiliateDefaultCommissionPercent:
        typeof doc.affiliateDefaultCommissionPercent === 'number' &&
        Number.isFinite(doc.affiliateDefaultCommissionPercent)
          ? Math.min(99, Math.max(1, Math.round(doc.affiliateDefaultCommissionPercent)))
          : 10,
      creditPricing: {
        imageGenerate:
          typeof rawPricing?.imageGenerate === 'number' && rawPricing.imageGenerate >= 0
            ? Math.round(rawPricing.imageGenerate)
            : DEFAULT_CREDIT_PRICING.imageGenerate,
        carouselPerSlide:
          typeof rawPricing?.carouselPerSlide === 'number' && rawPricing.carouselPerSlide >= 0
            ? Math.round(rawPricing.carouselPerSlide)
            : DEFAULT_CREDIT_PRICING.carouselPerSlide,
        reel2dBase:
          typeof rawPricing?.reel2dBase === 'number' && rawPricing.reel2dBase >= 0
            ? Math.round(rawPricing.reel2dBase)
            : DEFAULT_CREDIT_PRICING.reel2dBase,
        reelPaidVoiceExtra:
          typeof rawPricing?.reelPaidVoiceExtra === 'number' && rawPricing.reelPaidVoiceExtra >= 0
            ? Math.round(rawPricing.reelPaidVoiceExtra)
            : DEFAULT_CREDIT_PRICING.reelPaidVoiceExtra,
        longVideoBase:
          typeof rawPricing?.longVideoBase === 'number' && rawPricing.longVideoBase >= 0
            ? Math.round(rawPricing.longVideoBase)
            : DEFAULT_CREDIT_PRICING.longVideoBase,
        longVideoPaidVoicePerMin:
          typeof rawPricing?.longVideoPaidVoicePerMin === 'number' &&
          rawPricing.longVideoPaidVoicePerMin >= 0
            ? Math.round(rawPricing.longVideoPaidVoicePerMin)
            : DEFAULT_CREDIT_PRICING.longVideoPaidVoicePerMin,
        signupBonusFreeCredits:
          typeof rawPricing?.signupBonusFreeCredits === 'number' &&
          rawPricing.signupBonusFreeCredits >= 0
            ? Math.round(rawPricing.signupBonusFreeCredits)
            : DEFAULT_CREDIT_PRICING.signupBonusFreeCredits,
      },
      updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
      updatedByUserId: doc.updatedByUserId || '',
    };

    cachedSettings = { data: view, expiresAt: Date.now() + CACHE_TTL_MS };
    return view;
  } catch {
    return buildDefaultSettingsView();
  }
}

export async function getActiveRunwareModels(): Promise<IImageModelConfig[]> {
  const settings = await getEffectiveAiPlatformSettings();
  const active = settings.imageModels.filter((m) => m.enabled !== false && m.id.trim());
  return active.length > 0 ? active : getEnvDefaultImageModels();
}

export async function getActiveOpenRouterImageFallbackConfig(): Promise<{
  enabled: boolean;
  models: IImageModelConfig[];
  quality: OpenRouterImageQualitySetting;
}> {
  const settings = await getEffectiveAiPlatformSettings();
  const active = settings.openRouterImageModels.filter((m) => m.enabled !== false && m.id.trim());
  return {
    enabled: settings.openRouterImageFallbackEnabled !== false,
    models: active.length > 0 ? active : getEnvDefaultOpenRouterImageModels(),
    quality: settings.openRouterImageQuality || 'medium',
  };
}

export async function getActiveCreditPricing(): Promise<ICreditPricingConfig> {
  const settings = await getEffectiveAiPlatformSettings();
  return settings.creditPricing || { ...DEFAULT_CREDIT_PRICING };
}

export async function getActiveTextModels(): Promise<ITextModelConfig[]> {
  const settings = await getEffectiveAiPlatformSettings();
  const active = settings.textModels.filter((m) => m.enabled !== false && m.id.trim());
  return active.length > 0 ? active : getEnvDefaultTextModels();
}

export const RANDOM_BENGALI_OVERLAY_FONTS = [
  'Noto Sans Bengali',
  'Mina',
  'Noto Serif Bengali',
  'Atma',
  'Tiro Bangla',
  'Galada',
] as const;

export function pickRandomBengaliOverlayFont(): string {
  const idx = crypto.randomInt(0, RANDOM_BENGALI_OVERLAY_FONTS.length);
  return RANDOM_BENGALI_OVERLAY_FONTS[idx];
}

export async function getActiveOverlayFonts(): Promise<{
  bengaliFont: string;
  englishFont: string;
}> {
  const settings = await getEffectiveAiPlatformSettings();
  const configuredBengali = settings.bengaliOverlayFont?.trim() || '';
  const bengaliFont =
    !configuredBengali || /^(auto|random)$/i.test(configuredBengali)
      ? pickRandomBengaliOverlayFont()
      : configuredBengali;
  const englishFont =
    settings.englishOverlayFont?.trim() ||
    (process.platform === 'win32' ? 'Calibri' : 'Carlito');
  return { bengaliFont, englishFont };
}

export async function getActiveTtsConfig(): Promise<{
  ttsProvider: TtsProviderSetting;
  ttsEdgeVoice: string;
  ttsKokoroVoice: string;
  ttsElevenLabsVoiceId: string;
  ttsElevenLabsModelId: string;
  ttsZeoToolVoiceId: string;
  ttsZeoToolModelId: string;
}> {
  const settings = await getEffectiveAiPlatformSettings();
  return {
    ttsProvider: settings.ttsProvider,
    ttsEdgeVoice: settings.ttsEdgeVoice || 'bn-BD-PradeepNeural',
    ttsKokoroVoice: settings.ttsKokoroVoice || 'af_heart',
    ttsElevenLabsVoiceId: settings.ttsElevenLabsVoiceId || '',
    ttsElevenLabsModelId: settings.ttsElevenLabsModelId || 'eleven_v3',
    ttsZeoToolVoiceId: settings.ttsZeoToolVoiceId || '',
    ttsZeoToolModelId: settings.ttsZeoToolModelId || 'eleven_v4',
  };
}

export async function getActiveMediaRetentionPolicy(): Promise<{
  publishedVideoRetentionHours: number;
  publishedMediaRetentionDays: number;
  failedMediaRetentionDays: number;
}> {
  const settings = await getEffectiveAiPlatformSettings();
  return {
    publishedVideoRetentionHours: settings.publishedVideoRetentionHours,
    publishedMediaRetentionDays: settings.publishedMediaRetentionDays,
    failedMediaRetentionDays: settings.failedMediaRetentionDays,
  };
}

export async function getActiveGlobalTextBrain(): Promise<string> {
  const settings = await getEffectiveAiPlatformSettings();
  return settings.globalTextBrain?.trim() || '';
}

export async function getActiveGlobalImageBrain(): Promise<string> {
  const settings = await getEffectiveAiPlatformSettings();
  return settings.globalImageBrain?.trim() || '';
}

export interface UpdateAiSettingsInput {
  resetToDefaults?: boolean;
  imageModels?: Array<{
    id?: string;
    label?: string;
    steps?: number | null;
    cfgScale?: number | null;
    estimatedCostPerImageUsd?: number | null;
    enabled?: boolean;
  }>;
  openRouterImageFallbackEnabled?: boolean;
  openRouterImageModels?: Array<{
    id?: string;
    label?: string;
    estimatedCostPerImageUsd?: number | null;
    enabled?: boolean;
  }>;
  openRouterImageQuality?: OpenRouterImageQualitySetting;
  textModels?: Array<{
    id?: string;
    label?: string;
    enabled?: boolean;
  }>;
  bengaliOverlayFont?: string;
  englishOverlayFont?: string;
  ttsProvider?: TtsProviderSetting;
  ttsEdgeVoice?: string;
  ttsKokoroVoice?: string;
  ttsElevenLabsVoiceId?: string;
  ttsElevenLabsModelId?: string;
  ttsZeoToolVoiceId?: string;
  ttsZeoToolModelId?: string;
  publishedVideoRetentionHours?: number;
  publishedMediaRetentionDays?: number;
  failedMediaRetentionDays?: number;
  globalTextBrain?: string;
  globalImageBrain?: string;
  telegramVerificationForFreeCredits?: boolean;
  affiliateDefaultCommissionPercent?: number;
  creditPricing?: Partial<ICreditPricingConfig>;
}

function sanitizeImageModels(
  items: NonNullable<UpdateAiSettingsInput['imageModels']>,
): IImageModelConfig[] {
  const seen = new Set<string>();
  const normalized: IImageModelConfig[] = [];

  for (const item of items) {
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 120) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const label =
      typeof item.label === 'string' && item.label.trim()
        ? item.label.trim().slice(0, 100)
        : PRESET_IMAGE_MAP.get(id)?.label || id;

    const entry: IImageModelConfig = {
      id,
      label,
      estimatedCostPerImageUsd:
        typeof item.estimatedCostPerImageUsd === 'number' &&
        Number.isFinite(item.estimatedCostPerImageUsd) &&
        item.estimatedCostPerImageUsd >= 0
          ? Math.round(item.estimatedCostPerImageUsd * 100_000) / 100_000
          : estimateCostForImageModel(id),
      enabled: item.enabled !== false,
    };

    if (typeof item.steps === 'number' && Number.isFinite(item.steps)) {
      const s = Math.round(item.steps);
      if (s < 1 || s > 100) {
        throw new AppError(
          `Invalid steps (${item.steps}) for model ${id}; must be 1–100`,
          400,
          'VALIDATION_ERROR',
        );
      }
      entry.steps = s;
    }

    if (typeof item.cfgScale === 'number' && Number.isFinite(item.cfgScale)) {
      if (item.cfgScale < 0 || item.cfgScale > 30) {
        throw new AppError(
          `Invalid CFGScale (${item.cfgScale}) for model ${id}; must be 0–30`,
          400,
          'VALIDATION_ERROR',
        );
      }
      entry.cfgScale = Math.round(item.cfgScale * 100) / 100;
    }

    normalized.push(entry);
  }

  if (!normalized.some((m) => m.enabled)) {
    throw new AppError(
      'At least one enabled image model is required.',
      400,
      'VALIDATION_ERROR',
    );
  }

  return normalized;
}

function sanitizeTextModels(
  items: NonNullable<UpdateAiSettingsInput['textModels']>,
): ITextModelConfig[] {
  const seen = new Set<string>();
  const normalized: ITextModelConfig[] = [];

  for (const item of items) {
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 120) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const label =
      typeof item.label === 'string' && item.label.trim()
        ? item.label.trim().slice(0, 100)
        : PRESET_TEXT_MAP.get(id)?.label || id;

    normalized.push({
      id,
      label,
      enabled: item.enabled !== false,
    });
  }

  if (!normalized.some((m) => m.enabled)) {
    throw new AppError(
      'At least one enabled text LLM model is required.',
      400,
      'VALIDATION_ERROR',
    );
  }

  return normalized;
}

export async function updateAiPlatformSettings(params: {
  input: UpdateAiSettingsInput;
  actorUserId: string;
  actorRole: PlatformRole;
  ip?: string;
}): Promise<AiPlatformSettingsView> {
  if (params.input.resetToDefaults) {
    await PlatformSettings.deleteOne({ key: SETTINGS_KEY });
    invalidateAiPlatformSettingsCache();
    await AuditLog.create({
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      tenantId: '',
      action: 'RESET_AI_SETTINGS',
      targetType: 'PlatformSettings',
      targetId: SETTINGS_KEY,
      metadata: {},
      ip: params.ip || '',
    });
    return getEffectiveAiPlatformSettings({ bypassCache: true });
  }

  const current = await getEffectiveAiPlatformSettings({ bypassCache: true });
  const nextImageModels = Array.isArray(params.input.imageModels)
    ? sanitizeImageModels(params.input.imageModels)
    : current.imageModels;
  const nextTextModels = Array.isArray(params.input.textModels)
    ? sanitizeTextModels(params.input.textModels)
    : current.textModels;

  const bengaliOverlayFont =
    typeof params.input.bengaliOverlayFont === 'string'
      ? params.input.bengaliOverlayFont.trim().slice(0, 80)
      : current.bengaliOverlayFont;
  const englishOverlayFont =
    typeof params.input.englishOverlayFont === 'string'
      ? params.input.englishOverlayFont.trim().slice(0, 80)
      : current.englishOverlayFont;

  let ttsProvider = current.ttsProvider;
  if (params.input.ttsProvider !== undefined) {
    if (
      params.input.ttsProvider !== 'edge-tts' &&
      params.input.ttsProvider !== 'kokoro' &&
      params.input.ttsProvider !== 'elevenlabs' &&
      params.input.ttsProvider !== 'zeotool'
    ) {
      throw new AppError(
        'Invalid ttsProvider; expected edge-tts, kokoro, elevenlabs, or zeotool.',
        400,
        'VALIDATION_ERROR',
      );
    }
    ttsProvider = params.input.ttsProvider;
  }

  const ttsEdgeVoice =
    typeof params.input.ttsEdgeVoice === 'string'
      ? params.input.ttsEdgeVoice.trim().slice(0, 100) || resolveDefaultEdgeVoice()
      : current.ttsEdgeVoice;
  const ttsKokoroVoice =
    typeof params.input.ttsKokoroVoice === 'string'
      ? params.input.ttsKokoroVoice.trim().slice(0, 60) || 'af_heart'
      : current.ttsKokoroVoice;
  const ttsElevenLabsVoiceId =
    typeof params.input.ttsElevenLabsVoiceId === 'string'
      ? params.input.ttsElevenLabsVoiceId.trim().slice(0, 120)
      : current.ttsElevenLabsVoiceId;
  const ttsElevenLabsModelId =
    typeof params.input.ttsElevenLabsModelId === 'string'
      ? params.input.ttsElevenLabsModelId.trim().slice(0, 100) || 'eleven_v3'
      : current.ttsElevenLabsModelId;
  const ttsZeoToolVoiceId =
    typeof params.input.ttsZeoToolVoiceId === 'string'
      ? params.input.ttsZeoToolVoiceId.trim().slice(0, 120)
      : current.ttsZeoToolVoiceId;
  const ttsZeoToolModelId =
    typeof params.input.ttsZeoToolModelId === 'string'
      ? params.input.ttsZeoToolModelId.trim().slice(0, 100) || 'eleven_v4'
      : current.ttsZeoToolModelId;

  let publishedVideoRetentionHours = current.publishedVideoRetentionHours;
  if (params.input.publishedVideoRetentionHours !== undefined) {
    const num = Number(params.input.publishedVideoRetentionHours);
    if (!Number.isFinite(num) || num < 1 || num > 8760) {
      throw new AppError(
        'publishedVideoRetentionHours must be between 1 and 8760 hours',
        400,
        'VALIDATION_ERROR',
      );
    }
    publishedVideoRetentionHours = Math.round(num);
  }

  let publishedMediaRetentionDays = current.publishedMediaRetentionDays;
  if (params.input.publishedMediaRetentionDays !== undefined) {
    const num = Number(params.input.publishedMediaRetentionDays);
    if (!Number.isFinite(num) || num < 1 || num > 365) {
      throw new AppError(
        'publishedMediaRetentionDays must be between 1 and 365 days',
        400,
        'VALIDATION_ERROR',
      );
    }
    publishedMediaRetentionDays = Math.round(num);
  }

  let failedMediaRetentionDays = current.failedMediaRetentionDays;
  if (params.input.failedMediaRetentionDays !== undefined) {
    const num = Number(params.input.failedMediaRetentionDays);
    if (!Number.isFinite(num) || num < 1 || num > 365) {
      throw new AppError(
        'failedMediaRetentionDays must be between 1 and 365 days',
        400,
        'VALIDATION_ERROR',
      );
    }
    failedMediaRetentionDays = Math.round(num);
  }

  const globalTextBrain =
    typeof params.input.globalTextBrain === 'string'
      ? params.input.globalTextBrain.trim().slice(0, 30000)
      : current.globalTextBrain;

  const globalImageBrain =
    typeof params.input.globalImageBrain === 'string'
      ? params.input.globalImageBrain.trim().slice(0, 30000)
      : current.globalImageBrain;

  const openRouterImageFallbackEnabled =
    typeof params.input.openRouterImageFallbackEnabled === 'boolean'
      ? params.input.openRouterImageFallbackEnabled
      : current.openRouterImageFallbackEnabled;

  const nextOpenRouterImageModels: IImageModelConfig[] = Array.isArray(
    params.input.openRouterImageModels,
  )
    ? params.input.openRouterImageModels
        .filter((m): m is { id: string; label?: string; estimatedCostPerImageUsd?: number | null; enabled?: boolean } =>
          typeof m?.id === 'string' && Boolean(m.id.trim()),
        )
        .map((m) => {
          const id = m.id.trim().slice(0, 120);
          return {
            id,
            label: typeof m.label === 'string' && m.label.trim() ? m.label.trim().slice(0, 100) : id,
            estimatedCostPerImageUsd:
              typeof m.estimatedCostPerImageUsd === 'number' &&
              Number.isFinite(m.estimatedCostPerImageUsd) &&
              m.estimatedCostPerImageUsd >= 0
                ? Math.round(m.estimatedCostPerImageUsd * 100_000) / 100_000
                : 0.04,
            enabled: m.enabled !== false,
          };
        })
    : current.openRouterImageModels;

  const openRouterImageQuality: OpenRouterImageQualitySetting =
    params.input.openRouterImageQuality === 'auto' ||
    params.input.openRouterImageQuality === 'low' ||
    params.input.openRouterImageQuality === 'medium' ||
    params.input.openRouterImageQuality === 'high'
      ? params.input.openRouterImageQuality
      : current.openRouterImageQuality;

  const telegramVerificationForFreeCredits =
    typeof params.input.telegramVerificationForFreeCredits === 'boolean'
      ? params.input.telegramVerificationForFreeCredits
      : current.telegramVerificationForFreeCredits;

  const affiliateDefaultCommissionPercent =
    typeof params.input.affiliateDefaultCommissionPercent === 'number' &&
    Number.isFinite(params.input.affiliateDefaultCommissionPercent)
      ? Math.min(99, Math.max(1, Math.round(params.input.affiliateDefaultCommissionPercent)))
      : current.affiliateDefaultCommissionPercent;

  const clampCredit = (val: unknown, fallback: number): number => {
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) return fallback;
    return Math.min(100, Math.round(num));
  };

  const nextCreditPricing: ICreditPricingConfig = {
    imageGenerate: clampCredit(params.input.creditPricing?.imageGenerate, current.creditPricing.imageGenerate),
    carouselPerSlide: clampCredit(params.input.creditPricing?.carouselPerSlide, current.creditPricing.carouselPerSlide),
    reel2dBase: clampCredit(params.input.creditPricing?.reel2dBase, current.creditPricing.reel2dBase),
    reelPaidVoiceExtra: clampCredit(params.input.creditPricing?.reelPaidVoiceExtra, current.creditPricing.reelPaidVoiceExtra),
    longVideoBase: clampCredit(params.input.creditPricing?.longVideoBase, current.creditPricing.longVideoBase),
    longVideoPaidVoicePerMin: clampCredit(
      params.input.creditPricing?.longVideoPaidVoicePerMin,
      current.creditPricing.longVideoPaidVoicePerMin,
    ),
    signupBonusFreeCredits: clampCredit(
      params.input.creditPricing?.signupBonusFreeCredits,
      current.creditPricing.signupBonusFreeCredits,
    ),
  };

  await PlatformSettings.findOneAndUpdate(
    { key: SETTINGS_KEY },
    {
      $set: {
        imageModels: nextImageModels,
        openRouterImageFallbackEnabled,
        openRouterImageModels: nextOpenRouterImageModels,
        openRouterImageQuality,
        textModels: nextTextModels,
        bengaliOverlayFont,
        englishOverlayFont,
        ttsProvider,
        ttsEdgeVoice,
        ttsKokoroVoice,
        ttsElevenLabsVoiceId,
        ttsElevenLabsModelId,
        ttsZeoToolVoiceId,
        ttsZeoToolModelId,
        publishedVideoRetentionHours,
        publishedMediaRetentionDays,
        failedMediaRetentionDays,
        globalTextBrain,
        globalImageBrain,
        telegramVerificationForFreeCredits,
        affiliateDefaultCommissionPercent,
        creditPricing: nextCreditPricing,
        updatedByUserId: params.actorUserId,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  invalidateAiPlatformSettingsCache();

  await AuditLog.create({
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    tenantId: '',
    action: 'UPDATE_AI_SETTINGS',
    targetType: 'PlatformSettings',
    targetId: SETTINGS_KEY,
    metadata: {
      imageModelCount: nextImageModels.length,
      textModelCount: nextTextModels.length,
      primaryImageModel: nextImageModels.find((m) => m.enabled)?.id || '',
      primaryTextModel: nextTextModels.find((m) => m.enabled)?.id || '',
    },
    ip: params.ip || '',
  });

  return getEffectiveAiPlatformSettings({ bypassCache: true });
}

export interface AdminCostSummaryPayload {
  windowDays: number;
  overall: {
    totalPosts: number;
    pricedPosts: number;
    totalSpendUsd: number;
    imagePostsCount: number;
    imageAvgCostUsd: number;
    videoReelsCount: number;
    videoReelsAvgCostUsd: number;
  };
  byPostType: Array<{
    postType: string;
    count: number;
    pricedCount: number;
    totalCostUsd: number;
    avgCostUsd: number;
  }>;
  byImageModel: Array<{
    model: string;
    label: string;
    count: number;
    totalCostUsd: number;
    avgCostUsd: number;
    exactCount: number;
    estimatedCount: number;
  }>;
  recentPricedPosts: Array<{
    id: string;
    postType: string;
    topic: string;
    usedImageModel: string;
    usedTextModel: string;
    generationCostUsd: number;
    costIsEstimated: boolean;
    createdAt: string;
  }>;
  perUserPnl: TenantPnlRow[];
  recentTelemetry: TelemetryJobRow[];
}

/**
 * Aggregates generation costs across PostLogs for SUPER_ADMIN business & pricing decisions.
 */
export async function getAdminCostSummary(windowDays = 30): Promise<AdminCostSummaryPayload> {
  const safeDays = Math.min(365, Math.max(1, Math.round(windowDays)));
  const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);

  const docs = await PostLog.find({
    createdAt: { $gte: since },
    status: { $in: ['Published', 'Scheduled'] },
  })
    .select({
      postType: 1,
      topic: 1,
      usedImageModel: 1,
      usedTextModel: 1,
      generationCostUsd: 1,
      costIsEstimated: 1,
      createdAt: 1,
    })
    .sort({ createdAt: -1 })
    .lean();

  const roundUsd = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

  let totalSpendUsd = 0;
  let pricedPosts = 0;
  let imagePostsCount = 0;
  let imageSpendUsd = 0;
  let imagePricedCount = 0;
  let videoReelsCount = 0;
  let videoReelsSpendUsd = 0;
  let videoPricedCount = 0;

  const byTypeMap = new Map<
    string,
    { count: number; pricedCount: number; totalCostUsd: number }
  >();
  const byModelMap = new Map<
    string,
    { count: number; totalCostUsd: number; exactCount: number; estimatedCount: number }
  >();

  for (const doc of docs) {
    const cost =
      typeof doc.generationCostUsd === 'number' && doc.generationCostUsd > 0
        ? doc.generationCostUsd
        : 0;
    const isPriced = cost > 0;

    totalSpendUsd += cost;
    if (isPriced) pricedPosts += 1;

    if (doc.postType === 'Image' || doc.postType === 'Carousel' || doc.postType === 'Story') {
      imagePostsCount += 1;
      imageSpendUsd += cost;
      if (isPriced) imagePricedCount += 1;
    } else if (doc.postType === 'Reel' || doc.postType === 'Long_Video') {
      videoReelsCount += 1;
      videoReelsSpendUsd += cost;
      if (isPriced) videoPricedCount += 1;
    }

    const typeBucket = byTypeMap.get(doc.postType) || {
      count: 0,
      pricedCount: 0,
      totalCostUsd: 0,
    };
    typeBucket.count += 1;
    if (isPriced) typeBucket.pricedCount += 1;
    typeBucket.totalCostUsd += cost;
    byTypeMap.set(doc.postType, typeBucket);

    if (doc.usedImageModel) {
      const mBucket = byModelMap.get(doc.usedImageModel) || {
        count: 0,
        totalCostUsd: 0,
        exactCount: 0,
        estimatedCount: 0,
      };
      mBucket.count += 1;
      mBucket.totalCostUsd += cost;
      if (doc.costIsEstimated === false) mBucket.exactCount += 1;
      else mBucket.estimatedCount += 1;
      byModelMap.set(doc.usedImageModel, mBucket);
    }
  }

  const pnlPayload = await getPerUserPnlAndTelemetry(safeDays);

  return {
    windowDays: safeDays,
    overall: {
      totalPosts: docs.length,
      pricedPosts,
      totalSpendUsd: roundUsd(totalSpendUsd),
      imagePostsCount,
      imageAvgCostUsd:
        imagePricedCount > 0 ? roundUsd(imageSpendUsd / imagePricedCount) : 0,
      videoReelsCount,
      videoReelsAvgCostUsd:
        videoPricedCount > 0 ? roundUsd(videoReelsSpendUsd / videoPricedCount) : 0,
    },
    byPostType: Array.from(byTypeMap.entries()).map(([postType, b]) => ({
      postType,
      count: b.count,
      pricedCount: b.pricedCount,
      totalCostUsd: roundUsd(b.totalCostUsd),
      avgCostUsd: b.pricedCount > 0 ? roundUsd(b.totalCostUsd / b.pricedCount) : 0,
    })),
    byImageModel: Array.from(byModelMap.entries())
      .map(([model, b]) => ({
        model,
        label: PRESET_IMAGE_MAP.get(model)?.label || model,
        count: b.count,
        totalCostUsd: roundUsd(b.totalCostUsd),
        avgCostUsd: b.count > 0 ? roundUsd(b.totalCostUsd / b.count) : 0,
        exactCount: b.exactCount,
        estimatedCount: b.estimatedCount,
      }))
      .sort((a, b) => b.count - a.count),
    recentPricedPosts: docs
      .filter((d) => typeof d.generationCostUsd === 'number' && d.generationCostUsd > 0)
      .slice(0, 12)
      .map((d) => ({
        id: d._id.toString(),
        postType: d.postType,
        topic: d.topic,
        usedImageModel: d.usedImageModel || '',
        usedTextModel: d.usedTextModel || '',
        generationCostUsd: roundUsd(d.generationCostUsd || 0),
        costIsEstimated: d.costIsEstimated !== false,
        createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : '',
      })),
    perUserPnl: pnlPayload.perUserPnl,
    recentTelemetry: pnlPayload.recentTelemetry,
  };
}
