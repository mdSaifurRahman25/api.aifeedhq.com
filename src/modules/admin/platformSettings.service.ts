import mongoose from 'mongoose';
import { AppError } from '../../core/errors.js';
import { PlatformRole } from '../../core/userLookup.js';
import { AuditLog } from './auditLog.model.js';
import {
  IImageModelConfig,
  ITextModelConfig,
  PlatformSettings,
} from './platformSettings.model.js';

const SETTINGS_KEY = 'ai_models';
const CACHE_TTL_MS = 10_000;

export interface AiPlatformSettingsView {
  source: 'database' | 'defaults';
  imageModels: IImageModelConfig[];
  textModels: ITextModelConfig[];
  bengaliOverlayFont: string;
  englishOverlayFont: string;
  updatedAt: string | null;
  updatedByUserId: string;
}

const BUILTIN_IMAGE_PRESETS: readonly IImageModelConfig[] = [
  {
    id: 'runware:100@1',
    label: 'FLUX.1 [schnell] (Ultra-Low Cost)',
    steps: 4,
    cfgScale: 1,
    enabled: true,
  },
  {
    id: 'runware:101@1',
    label: 'FLUX.1 [dev] (Balanced Quality)',
    steps: 20,
    cfgScale: 3.5,
    enabled: true,
  },
  {
    id: 'runware:97@2',
    label: 'HiDream-I1 Dev (17B Fallback)',
    steps: 20,
    cfgScale: 5,
    enabled: true,
  },
];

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

const PRESET_IMAGE_MAP = new Map(BUILTIN_IMAGE_PRESETS.map((m) => [m.id, m]));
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
    return preset ? { ...preset } : { id, label: id, enabled: true };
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

function buildDefaultSettingsView(): AiPlatformSettingsView {
  return {
    source: 'defaults',
    imageModels: getEnvDefaultImageModels(),
    textModels: getEnvDefaultTextModels(),
    bengaliOverlayFont: process.env.BENGALI_OVERLAY_FONT?.trim() || 'Hind Siliguri',
    englishOverlayFont: process.env.ENGLISH_OVERLAY_FONT?.trim() || '',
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
      bengaliOverlayFont:
        doc.bengaliOverlayFont?.trim() ||
        process.env.BENGALI_OVERLAY_FONT?.trim() ||
        'Hind Siliguri',
      englishOverlayFont:
        typeof doc.englishOverlayFont === 'string'
          ? doc.englishOverlayFont.trim()
          : process.env.ENGLISH_OVERLAY_FONT?.trim() || '',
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

export interface UpdateAiSettingsInput {
  resetToDefaults?: boolean;
  imageModels?: Array<{
    id?: string;
    label?: string;
    steps?: number | null;
    cfgScale?: number | null;
    enabled?: boolean;
  }>;
  textModels?: Array<{
    id?: string;
    label?: string;
    enabled?: boolean;
  }>;
  bengaliOverlayFont?: string;
  englishOverlayFont?: string;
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

  await PlatformSettings.findOneAndUpdate(
    { key: SETTINGS_KEY },
    {
      $set: {
        imageModels: nextImageModels,
        textModels: nextTextModels,
        bengaliOverlayFont,
        englishOverlayFont,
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
