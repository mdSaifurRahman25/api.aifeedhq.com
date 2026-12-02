import fs from 'node:fs/promises';
import path from 'node:path';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { getActiveTtsConfig } from '../admin/platformSettings.service.js';

export type TtsProvider = 'elevenlabs' | 'edge-tts';

export interface TtsResult {
  filePath: string;
  provider: TtsProvider;
  voice?: string;
}

export function getAvailableTtsProvider(): TtsProvider {
  return process.env.ELEVENLABS_API_KEY ? 'elevenlabs' : 'edge-tts';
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

async function synthesizeWithElevenLabs(params: {
  text: string;
  outputPath: string;
  voiceId: string;
  modelId: string;
}): Promise<void> {
  const apiKey = process.env.ELEVENLABS_API_KEY!;
  const voiceId =
    params.voiceId.trim() || process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM';
  const modelId =
    params.modelId.trim() || process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2';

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
 * Synthesizes speech audio (`.mp3`) using the Super Admin configured Bangladeshi Edge-TTS
 * voice by default, or ElevenLabs custom Voice ID when explicitly selected and API-configured.
 */
export async function synthesizeSpeech(
  text: string,
  outputPath: string,
): Promise<TtsResult> {
  const cleanText = text.trim();
  if (!cleanText) {
    throw new Error('Cannot synthesize empty voiceover text');
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const ttsConfig = await getActiveTtsConfig();

  if (ttsConfig.ttsProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY?.trim()) {
    const voiceId =
      ttsConfig.ttsElevenLabsVoiceId ||
      process.env.ELEVENLABS_VOICE_ID ||
      '21m00Tcm4TlvDq8ikWAM';
    await synthesizeWithElevenLabs({
      text: cleanText,
      outputPath,
      voiceId,
      modelId: ttsConfig.ttsElevenLabsModelId,
    });
    return {
      filePath: outputPath,
      provider: 'elevenlabs',
      voice: voiceId,
    };
  }

  if (ttsConfig.ttsProvider === 'elevenlabs' && !process.env.ELEVENLABS_API_KEY?.trim()) {
    console.warn(
      '[tts] ElevenLabs is selected in Super Admin settings, but ELEVENLABS_API_KEY is not configured; falling back to Edge-TTS.',
    );
  }

  const edgeVoice = resolveEdgeVoiceForText(cleanText, ttsConfig.ttsEdgeVoice);
  await synthesizeWithEdgeTts(cleanText, outputPath, edgeVoice);

  return {
    filePath: outputPath,
    provider: 'edge-tts',
    voice: edgeVoice,
  };
}
