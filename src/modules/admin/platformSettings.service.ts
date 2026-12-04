import mongoose from 'mongoose';
import { AppError } from '../../core/errors.js';
import { PlatformRole } from '../../core/userLookup.js';
import { PostLog } from '../posts/posts.model.js';
import { AuditLog } from './auditLog.model.js';
import {
  IImageModelConfig,
  ITextModelConfig,
  PlatformSettings,
  TtsProviderSetting,
} from './platformSettings.model.js';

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
  textModels: ITextModelConfig[];
  imagePresets: ImageModelPreset[];
  bengaliOverlayFont: string;
  englishOverlayFont: string;
  ttsProvider: TtsProviderSetting;
  ttsEdgeVoice: string;
  ttsFishAudioVoiceId: string;
  ttsFishAudioModel: string;
  ttsElevenLabsVoiceId: string;
  ttsElevenLabsModelId: string;
  fishAudioApiKeyConfigured: boolean;
  elevenLabsApiKeyConfigured: boolean;
  ttsPresets: TtsVoicePreset[];
  publishedVideoRetentionHours: number;
  publishedMediaRetentionDays: number;
  failedMediaRetentionDays: number;
  updatedAt: string | null;
  updatedByUserId: string;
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
    id: 'fish-audio-custom',
    provider: 'fish-audio',
    label: 'Fish Audio (Voice Clone · Low Cost)',
    gender: 'Custom',
    locale: 'bn / 80+',
    notes: 'Low-cost voice cloning from 10-15s Bengali audio (~$0.035-$0.045/min with FISH_AUDIO_API_KEY).',
  },
  {
    id: 'elevenlabs-custom',
    provider: 'elevenlabs',
    label: 'ElevenLabs (Voice Clone · Pro)',
    gender: 'Custom',
    locale: 'bn / 70+',
    notes: 'Industry-popular voice cloning (use eleven_v3 for Bengali + ELEVENLABS_API_KEY).',
  },
];

export const IMAGE_PRESET_CATALOG: readonly ImageModelPreset[] = [
  {
    id: 'runware:100@1',
    label: 'FLUX.1 [schnell] (Ultra-Low Cost)',
    tier: 'Ultra Cheap',
    notes: '4-step fast visuals (~$0.0015/img). Best for pure scenes without embedded text.',
    steps: 4,
    cfgScale: 1,
    estimatedCostPerImageUsd: 0.0015,
    estimatedCostPerReelUsd: 0.006,
  },
  {
    id: 'runware:97@3',
    label: 'HiDream-I1 Fast (Budget Photoreal)',
    tier: 'Low Cost',
    notes: '17B fast distilled model with rich contrast (~$0.006/img).',
    steps: 16,
    cfgScale: 1,
    estimatedCostPerImageUsd: 0.006,
    estimatedCostPerReelUsd: 0.024,
  },
  {
    id: 'runware:97@2',
    label: 'HiDream-I1 Dev (Balanced Color & Quality)',
    tier: 'Balanced',
    notes: 'Richer colors, lighting & clean editorial scenes (~$0.008/img).',
    steps: 20,
    cfgScale: 5,
    estimatedCostPerImageUsd: 0.008,
    estimatedCostPerReelUsd: 0.032,
  },
  {
    id: 'runware:101@1',
    label: 'FLUX.1 [dev] (Crisp Details & No-Text)',
    tier: 'High Value',
    notes: 'Sharp details + CFGScale 3.5 negativePrompt blocks unwanted chart numbers (~$0.011/img).',
    steps: 20,
    cfgScale: 3.5,
    estimatedCostPerImageUsd: 0.011,
    estimatedCostPerReelUsd: 0.044,
  },
  {
    id: 'bytedance:seedream@5.5',
    label: 'Seedream 5.5 (Premium Clean Graphics)',
    tier: 'Premium',
    notes: 'Highest visual fidelity & clean graphic composition ($0.02/img).',
    estimatedCostPerImageUsd: 0.02,
    estimatedCostPerReelUsd: 0.08,
  },
];

const DEFAULT_ACTIVE_IMAGE_IDS = ['runware:100@1', 'runware:101@1', 'runware:97@2'] as const;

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
  return 0.008;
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

function buildDefaultSettingsView(): AiPlatformSettingsView {
  return {
    source: 'defaults',
    imageModels: getEnvDefaultImageModels(),
    textModels: getEnvDefaultTextModels(),
    imagePresets: [...IMAGE_PRESET_CATALOG],
    bengaliOverlayFont: process.env.BENGALI_OVERLAY_FONT?.trim() || 'Hind Siliguri',
    englishOverlayFont: process.env.ENGLISH_OVERLAY_FONT?.trim() || '',
    ttsProvider: 'edge-tts',
    ttsEdgeVoice: resolveDefaultEdgeVoice(),
    ttsFishAudioVoiceId: process.env.FISH_AUDIO_VOICE_ID?.trim() || '',
    ttsFishAudioModel: process.env.FISH_AUDIO_MODEL?.trim() || 's2.1-pro',
    ttsElevenLabsVoiceId: process.env.ELEVENLABS_VOICE_ID?.trim() || '',
    ttsElevenLabsModelId: process.env.ELEVENLABS_MODEL_ID?.trim() || 'eleven_v3',
    fishAudioApiKeyConfigured: Boolean(process.env.FISH_AUDIO_API_KEY?.trim()),
    elevenLabsApiKeyConfigured: Boolean(process.env.ELEVENLABS_API_KEY?.trim()),
    ttsPresets: [...TTS_VOICE_PRESETS],
    publishedVideoRetentionHours: resolveDefaultPublishedVideoRetentionHours(),
    publishedMediaRetentionDays: resolveDefaultPublishedRetentionDays(),
    failedMediaRetentionDays: resolveDefaultFailedRetentionDays(),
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
        doc.bengaliOverlayFont?.trim() ||
        process.env.BENGALI_OVERLAY_FONT?.trim() ||
        'Hind Siliguri',
      englishOverlayFont:
        typeof doc.englishOverlayFont === 'string'
          ? doc.englishOverlayFont.trim()
          : process.env.ENGLISH_OVERLAY_FONT?.trim() || '',
      ttsProvider:
        doc.ttsProvider === 'elevenlabs' || doc.ttsProvider === 'fish-audio'
          ? doc.ttsProvider
          : 'edge-tts',
      ttsEdgeVoice: doc.ttsEdgeVoice?.trim() || resolveDefaultEdgeVoice(),
      ttsFishAudioVoiceId:
        typeof doc.ttsFishAudioVoiceId === 'string'
          ? doc.ttsFishAudioVoiceId.trim()
          : process.env.FISH_AUDIO_VOICE_ID?.trim() || '',
      ttsFishAudioModel:
        doc.ttsFishAudioModel?.trim() ||
        process.env.FISH_AUDIO_MODEL?.trim() ||
        's2.1-pro',
      ttsElevenLabsVoiceId:
        typeof doc.ttsElevenLabsVoiceId === 'string'
          ? doc.ttsElevenLabsVoiceId.trim()
          : process.env.ELEVENLABS_VOICE_ID?.trim() || '',
      ttsElevenLabsModelId:
        doc.ttsElevenLabsModelId?.trim() ||
        process.env.ELEVENLABS_MODEL_ID?.trim() ||
        'eleven_v3',
      fishAudioApiKeyConfigured: Boolean(process.env.FISH_AUDIO_API_KEY?.trim()),
      elevenLabsApiKeyConfigured: Boolean(process.env.ELEVENLABS_API_KEY?.trim()),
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

export async function getActiveTextModels(): Promise<ITextModelConfig[]> {
  const settings = await getEffectiveAiPlatformSettings();
  const active = settings.textModels.filter((m) => m.enabled !== false && m.id.trim());
  return active.length > 0 ? active : getEnvDefaultTextModels();
}

export async function getActiveOverlayFonts(): Promise<{
  bengaliFont: string;
  englishFont: string;
}> {
  const settings = await getEffectiveAiPlatformSettings();
  const bengaliFont = settings.bengaliOverlayFont?.trim() || 'Hind Siliguri';
  const englishFont =
    settings.englishOverlayFont?.trim() ||
    (process.platform === 'win32' ? 'Calibri' : 'Carlito');
  return { bengaliFont, englishFont };
}

export async function getActiveTtsConfig(): Promise<{
  ttsProvider: TtsProviderSetting;
  ttsEdgeVoice: string;
  ttsFishAudioVoiceId: string;
  ttsFishAudioModel: string;
  ttsElevenLabsVoiceId: string;
  ttsElevenLabsModelId: string;
}> {
  const settings = await getEffectiveAiPlatformSettings();
  return {
    ttsProvider: settings.ttsProvider,
    ttsEdgeVoice: settings.ttsEdgeVoice || 'bn-BD-PradeepNeural',
    ttsFishAudioVoiceId: settings.ttsFishAudioVoiceId || '',
    ttsFishAudioModel: settings.ttsFishAudioModel || 's2.1-pro',
    ttsElevenLabsVoiceId: settings.ttsElevenLabsVoiceId || '',
    ttsElevenLabsModelId: settings.ttsElevenLabsModelId || 'eleven_v3',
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
  textModels?: Array<{
    id?: string;
    label?: string;
    enabled?: boolean;
  }>;
  bengaliOverlayFont?: string;
  englishOverlayFont?: string;
  ttsProvider?: TtsProviderSetting;
  ttsEdgeVoice?: string;
  ttsFishAudioVoiceId?: string;
  ttsFishAudioModel?: string;
  ttsElevenLabsVoiceId?: string;
  ttsElevenLabsModelId?: string;
  publishedVideoRetentionHours?: number;
  publishedMediaRetentionDays?: number;
  failedMediaRetentionDays?: number;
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
      ? params.input.bengaliOverlayFont.trim().slice(0, 80) || 'Hind Siliguri'
      : current.bengaliOverlayFont;
  const englishOverlayFont =
    typeof params.input.englishOverlayFont === 'string'
      ? params.input.englishOverlayFont.trim().slice(0, 80)
      : current.englishOverlayFont;

  let ttsProvider = current.ttsProvider;
  if (params.input.ttsProvider !== undefined) {
    if (
      params.input.ttsProvider !== 'edge-tts' &&
      params.input.ttsProvider !== 'fish-audio' &&
      params.input.ttsProvider !== 'elevenlabs'
    ) {
      throw new AppError(
        'Invalid ttsProvider; expected edge-tts, fish-audio, or elevenlabs.',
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
  const ttsFishAudioVoiceId =
    typeof params.input.ttsFishAudioVoiceId === 'string'
      ? params.input.ttsFishAudioVoiceId.trim().slice(0, 120)
      : current.ttsFishAudioVoiceId;
  const ttsFishAudioModel =
    typeof params.input.ttsFishAudioModel === 'string'
      ? params.input.ttsFishAudioModel.trim().slice(0, 80) || 's2.1-pro'
      : current.ttsFishAudioModel;
  const ttsElevenLabsVoiceId =
    typeof params.input.ttsElevenLabsVoiceId === 'string'
      ? params.input.ttsElevenLabsVoiceId.trim().slice(0, 120)
      : current.ttsElevenLabsVoiceId;
  const ttsElevenLabsModelId =
    typeof params.input.ttsElevenLabsModelId === 'string'
      ? params.input.ttsElevenLabsModelId.trim().slice(0, 100) || 'eleven_v3'
      : current.ttsElevenLabsModelId;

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

  await PlatformSettings.findOneAndUpdate(
    { key: SETTINGS_KEY },
    {
      $set: {
        imageModels: nextImageModels,
        textModels: nextTextModels,
        bengaliOverlayFont,
        englishOverlayFont,
        ttsProvider,
        ttsEdgeVoice,
        ttsFishAudioVoiceId,
        ttsFishAudioModel,
        ttsElevenLabsVoiceId,
        ttsElevenLabsModelId,
        publishedVideoRetentionHours,
        publishedMediaRetentionDays,
        failedMediaRetentionDays,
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
  };
}
