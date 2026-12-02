import fs from 'node:fs/promises';
import path from 'node:path';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { getActiveTtsConfig } from '../admin/platformSettings.service.js';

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
