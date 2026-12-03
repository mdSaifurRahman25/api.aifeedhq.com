import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { AppError } from '../../core/errors.js';
import { getActiveTtsConfig } from '../admin/platformSettings.service.js';
import { IWorkspaceConfig, WorkspaceConfig } from '../workspaces/workspaces.model.js';

export type TtsProvider = 'elevenlabs' | 'fish-audio' | 'edge-tts';

export interface TtsResult {
  filePath: string;
  provider: TtsProvider;
  voice?: string;
  usedFallback?: boolean;
}

export interface TtsOverrideConfig {
  ttsProvider?: TtsProvider;
  ttsEdgeVoice?: string;
  ttsFishAudioVoiceId?: string;
  ttsFishAudioModel?: string;
  ttsElevenLabsVoiceId?: string;
  ttsElevenLabsModelId?: string;
}

export function getAvailableTtsProvider(): TtsProvider {
  if (process.env.FISH_AUDIO_API_KEY?.trim()) return 'fish-audio';
  if (process.env.ELEVENLABS_API_KEY?.trim()) return 'elevenlabs';
  return 'edge-tts';
}

export function resolveEdgeVoiceForText(
  text: string,
  preferredVoice?: string,
): string {
  const configured = preferredVoice?.trim() || process.env.EDGE_TTS_VOICE?.trim() || '';
  const hasBengali = /[\u0980-\u09FF]/.test(text);
  if (hasBengali) {
    return configured.startsWith('bn-') ? configured : 'bn-BD-PradeepNeural';
  }
  if (configured && !configured.startsWith('bn-')) {
    return configured;
  }
  return 'en-US-AriaNeural';
}

function parseClampedEnvFloat(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

async function synthesizeWithFishAudio(params: {
  text: string;
  outputPath: string;
  referenceId: string;
  model: string;
}): Promise<void> {
  const apiKey = process.env.FISH_AUDIO_API_KEY!.trim();
  const model =
    params.model.trim() || process.env.FISH_AUDIO_MODEL?.trim() || 's2.1-pro';
  const referenceId =
    params.referenceId.trim() || process.env.FISH_AUDIO_VOICE_ID?.trim() || '';

  const payload: Record<string, unknown> = {
    text: params.text,
    format: 'mp3',
    normalize: true,
    temperature: parseClampedEnvFloat(process.env.FISH_AUDIO_TEMPERATURE, 0.4, 0.1, 1.0),
    top_p: parseClampedEnvFloat(process.env.FISH_AUDIO_TOP_P, 0.7, 0.1, 1.0),
    repetition_penalty: parseClampedEnvFloat(
      process.env.FISH_AUDIO_REPETITION_PENALTY,
      1.1,
      0.9,
      2.0,
    ),
    ...(referenceId ? { reference_id: referenceId } : {}),
  };

  const res = await fetch('https://api.fish.audio/v1/tts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      model,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Fish Audio TTS error (${res.status}): ${errText.slice(0, 300)}`);
  }

  const audioBuffer = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(params.outputPath, audioBuffer);
}

async function synthesizeWithElevenLabs(params: {
  text: string;
  outputPath: string;
  voiceId: string;
  modelId: string;
}): Promise<void> {
  const apiKey = process.env.ELEVENLABS_API_KEY!.trim();
  const voiceId =
    params.voiceId.trim() || process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM';
  const modelId =
    params.modelId.trim() || process.env.ELEVENLABS_MODEL_ID || 'eleven_v3';

  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'xi-api-key': apiKey,
      },
      body: JSON.stringify({
        text: params.text,
        model_id: modelId,
        output_format: 'mp3_44100_128',
      }),
    },
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`ElevenLabs TTS error (${res.status}): ${errText.slice(0, 300)}`);
  }

  const audioBuffer = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(params.outputPath, audioBuffer);
}

async function synthesizeWithEdgeTts(
  text: string,
  outputPath: string,
  voice: string,
): Promise<void> {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

  const outputDir = path.dirname(outputPath);
  const { audioFilePath } = await tts.toFile(outputDir, text);
  if (path.resolve(audioFilePath) !== path.resolve(outputPath)) {
    await fs.rename(audioFilePath, outputPath);
  }
}

/**
 * Synthesizes speech audio (`.mp3`) using the active Super Admin provider (`edge-tts`,
 * `fish-audio`, or `elevenlabs`), gracefully falling back to Bangladeshi Edge-TTS if a
 * commercial provider key is not configured yet.
 */
export async function synthesizeSpeech(
  text: string,
  outputPath: string,
  overrideConfig?: TtsOverrideConfig,
): Promise<TtsResult> {
  const cleanText = text.trim();
  if (!cleanText) {
    throw new Error('Cannot synthesize empty voiceover text');
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const storedConfig = await getActiveTtsConfig();
  const effective = {
    ttsProvider: overrideConfig?.ttsProvider || storedConfig.ttsProvider,
    ttsEdgeVoice: overrideConfig?.ttsEdgeVoice || storedConfig.ttsEdgeVoice,
    ttsFishAudioVoiceId:
      overrideConfig?.ttsFishAudioVoiceId ?? storedConfig.ttsFishAudioVoiceId,
    ttsFishAudioModel:
      overrideConfig?.ttsFishAudioModel || storedConfig.ttsFishAudioModel,
    ttsElevenLabsVoiceId:
      overrideConfig?.ttsElevenLabsVoiceId ?? storedConfig.ttsElevenLabsVoiceId,
    ttsElevenLabsModelId:
      overrideConfig?.ttsElevenLabsModelId || storedConfig.ttsElevenLabsModelId,
  };

  if (effective.ttsProvider === 'fish-audio') {
    if (process.env.FISH_AUDIO_API_KEY?.trim()) {
      const refId =
        effective.ttsFishAudioVoiceId || process.env.FISH_AUDIO_VOICE_ID?.trim() || '';
      await synthesizeWithFishAudio({
        text: cleanText,
        outputPath,
        referenceId: refId,
        model: effective.ttsFishAudioModel,
      });
      return {
        filePath: outputPath,
        provider: 'fish-audio',
        voice: refId || effective.ttsFishAudioModel,
        usedFallback: false,
      };
    }
    console.warn(
      '[tts] Fish Audio is selected, but FISH_AUDIO_API_KEY is not configured; falling back to Bangladeshi Edge-TTS.',
    );
  }

  if (effective.ttsProvider === 'elevenlabs') {
    if (process.env.ELEVENLABS_API_KEY?.trim()) {
      const voiceId =
        effective.ttsElevenLabsVoiceId ||
        process.env.ELEVENLABS_VOICE_ID ||
        '21m00Tcm4TlvDq8ikWAM';
      await synthesizeWithElevenLabs({
        text: cleanText,
        outputPath,
        voiceId,
        modelId: effective.ttsElevenLabsModelId,
      });
      return {
        filePath: outputPath,
        provider: 'elevenlabs',
        voice: voiceId,
        usedFallback: false,
      };
    }
    console.warn(
      '[tts] ElevenLabs is selected, but ELEVENLABS_API_KEY is not configured; falling back to Bangladeshi Edge-TTS.',
    );
  }

  const edgeVoice = resolveEdgeVoiceForText(cleanText, effective.ttsEdgeVoice);
  await synthesizeWithEdgeTts(cleanText, outputPath, edgeVoice);

  return {
    filePath: outputPath,
    provider: 'edge-tts',
    voice: edgeVoice,
    usedFallback: effective.ttsProvider !== 'edge-tts',
  };
}

function selectCloningProvider(
  preferredProvider: TtsProvider,
): 'fish-audio' | 'elevenlabs' | null {
  const hasFish = Boolean(process.env.FISH_AUDIO_API_KEY?.trim());
  const hasEl = Boolean(process.env.ELEVENLABS_API_KEY?.trim());
  if (preferredProvider === 'fish-audio' && hasFish) return 'fish-audio';
  if (preferredProvider === 'elevenlabs' && hasEl) return 'elevenlabs';
  if (hasFish) return 'fish-audio';
  if (hasEl) return 'elevenlabs';
  return null;
}

async function cloneOnFishAudio(params: {
  title: string;
  audioBuffer: Buffer;
  fileName: string;
  mimeType: string;
}): Promise<string> {
  const apiKey = process.env.FISH_AUDIO_API_KEY!.trim();
  const form = new FormData();
  form.append('type', 'tts');
  form.append('title', params.title.slice(0, 80));
  form.append('description', 'AIFeedHQ Brand Voice');
  form.append('visibility', 'private');
  form.append('train_mode', 'fast');
  form.append('enhance_audio_quality', 'true');
  form.append(
    'voices',
    new Blob([new Uint8Array(params.audioBuffer)], { type: params.mimeType }),
    params.fileName,
  );

  const res = await fetch('https://api.fish.audio/model', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.warn(`[tts:clone] Fish Audio clone failed (${res.status}): ${errText.slice(0, 300)}`);
    throw new AppError(
      'Voice training could not be completed right now. Please try again shortly.',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  const data = (await res.json()) as { _id?: string; id?: string };
  const modelId = (data._id || data.id || '').trim();
  if (!modelId) {
    throw new AppError(
      'Voice training did not return a valid voice profile.',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }
  return modelId;
}

async function cloneOnElevenLabs(params: {
  title: string;
  audioBuffer: Buffer;
  fileName: string;
  mimeType: string;
}): Promise<string> {
  const apiKey = process.env.ELEVENLABS_API_KEY!.trim();
  const form = new FormData();
  form.append('name', params.title.slice(0, 80));
  form.append('description', 'AIFeedHQ Brand Voice');
  form.append(
    'files',
    new Blob([new Uint8Array(params.audioBuffer)], { type: params.mimeType }),
    params.fileName,
  );

  const res = await fetch('https://api.elevenlabs.io/v1/voices/add', {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      Accept: 'application/json',
    },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.warn(`[tts:clone] ElevenLabs clone failed (${res.status}): ${errText.slice(0, 300)}`);
    throw new AppError(
      'Voice training could not be completed right now. Please try again shortly.',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  const data = (await res.json()) as { voice_id?: string };
  const voiceId = (data.voice_id || '').trim();
  if (!voiceId) {
    throw new AppError(
      'Voice training did not return a valid voice profile.',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }
  return voiceId;
}

/**
 * Clones a user-uploaded audio sample onto whichever backend voice engine is active/available
 * in Super Admin settings without exposing vendor names to tenants.
 */
export async function cloneVoiceFromAudioBuffer(params: {
  title: string;
  audioBuffer: Buffer;
  fileName: string;
  mimeType: string;
  targetProvider?: 'fish-audio' | 'elevenlabs';
}): Promise<{ provider: 'fish-audio' | 'elevenlabs'; voiceId: string }> {
  const active = await getActiveTtsConfig();
  const provider =
    params.targetProvider || selectCloningProvider(active.ttsProvider);

  if (!provider) {
    throw new AppError(
      'Custom voice training is currently unavailable on this server. Your sample was saved cleanly.',
      503,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  if (provider === 'fish-audio') {
    const voiceId = await cloneOnFishAudio(params);
    return { provider: 'fish-audio', voiceId };
  }

  const voiceId = await cloneOnElevenLabs(params);
  return { provider: 'elevenlabs', voiceId };
}

async function loadSampleAudioBuffer(
  sampleUrl: string,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const cleanUrl = sampleUrl.trim();
  const uploadsMarker = '/uploads/voices/';
  const markerIndex = cleanUrl.indexOf(uploadsMarker);
  if (markerIndex !== -1) {
    const fileName = path.basename(cleanUrl.slice(markerIndex + uploadsMarker.length));
    if (fileName) {
      const localPath = path.resolve(process.cwd(), 'uploads', 'voices', fileName);
      try {
        const buffer = await fs.readFile(localPath);
        const ext = path.extname(fileName).toLowerCase();
        const mimeType =
          ext === '.wav'
            ? 'audio/wav'
            : ext === '.m4a'
              ? 'audio/mp4'
              : ext === '.ogg'
                ? 'audio/ogg'
                : 'audio/mpeg';
        return { buffer, mimeType };
      } catch {
        // Fall through to remote fetch if the local file is not on disk (e.g. R2 worker)
      }
    }
  }

  const res = await fetch(cleanUrl, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch saved voice sample (${res.status})`);
  }
  return {
    buffer: Buffer.from(await res.arrayBuffer()),
    mimeType: res.headers.get('content-type') || 'audio/mpeg',
  };
}

async function syncWorkspaceVoiceToProvider(
  workspace: IWorkspaceConfig,
  provider: 'fish-audio' | 'elevenlabs',
): Promise<string | null> {
  if (!workspace.voiceSampleUrl?.trim()) return null;
  try {
    const { buffer, mimeType } = await loadSampleAudioBuffer(workspace.voiceSampleUrl);
    const cloned = await cloneVoiceFromAudioBuffer({
      title: workspace.voiceName || workspace.name || `ws-${crypto.randomUUID().slice(0, 6)}`,
      audioBuffer: buffer,
      fileName: 'brand-voice.mp3',
      mimeType,
      targetProvider: provider,
    });
    const field = provider === 'fish-audio' ? 'voiceFishAudioId' : 'voiceElevenLabsId';
    await WorkspaceConfig.findByIdAndUpdate(workspace._id, {
      $set: { [field]: cloned.voiceId, voiceStatus: 'ready', voiceError: '' },
    });
    return cloned.voiceId;
  } catch (err) {
    console.warn('[tts:workspace] Cross-engine sync skipped:', err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Resolves a workspace's white-label trained brand voice for whichever TTS engine Super Admin
 * has currently activated. If Super Admin switched engines since upload, lazily clones from the
 * stored `voiceSampleUrl` once and caches the new ID automatically.
 */
export async function resolveWorkspaceVoiceOverride(
  workspace: IWorkspaceConfig | null | undefined,
): Promise<TtsOverrideConfig | undefined> {
  if (!workspace) return undefined;

  const active = await getActiveTtsConfig();

  if (active.ttsProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY?.trim()) {
    const voiceId =
      workspace.voiceFishAudioId?.trim() ||
      (await syncWorkspaceVoiceToProvider(workspace, 'fish-audio'));
    if (voiceId) {
      return {
        ttsProvider: 'fish-audio',
        ttsFishAudioVoiceId: voiceId,
      };
    }
  }

  if (active.ttsProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY?.trim()) {
    const voiceId =
      workspace.voiceElevenLabsId?.trim() ||
      (await syncWorkspaceVoiceToProvider(workspace, 'elevenlabs'));
    if (voiceId) {
      return {
        ttsProvider: 'elevenlabs',
        ttsElevenLabsVoiceId: voiceId,
      };
    }
  }

  // If platform default is Edge-TTS for standard workspaces, still honor an already-trained
  // workspace brand voice whenever its configured engine key is present on the server.
  if (workspace.voiceFishAudioId?.trim() && process.env.FISH_AUDIO_API_KEY?.trim()) {
    return {
      ttsProvider: 'fish-audio',
      ttsFishAudioVoiceId: workspace.voiceFishAudioId.trim(),
    };
  }
  if (workspace.voiceElevenLabsId?.trim() && process.env.ELEVENLABS_API_KEY?.trim()) {
    return {
      ttsProvider: 'elevenlabs',
      ttsElevenLabsVoiceId: workspace.voiceElevenLabsId.trim(),
    };
  }

  return undefined;
}
