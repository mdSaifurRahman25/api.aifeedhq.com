import fs from 'node:fs/promises';
import path from 'node:path';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

export type TtsProvider = 'elevenlabs' | 'edge-tts';

export interface TtsResult {
  filePath: string;
  provider: TtsProvider;
}

export function getAvailableTtsProvider(): TtsProvider {
  return process.env.ELEVENLABS_API_KEY ? 'elevenlabs' : 'edge-tts';
}

function selectEdgeVoice(text: string): string {
  if (process.env.EDGE_TTS_VOICE?.trim()) {
    return process.env.EDGE_TTS_VOICE.trim();
  }
  const hasBengali = /[\u0980-\u09FF]/.test(text);
  return hasBengali ? 'bn-BD-NabanitaNeural' : 'en-US-AriaNeural';
}

async function synthesizeWithElevenLabs(text: string, outputPath: string): Promise<void> {
  const apiKey = process.env.ELEVENLABS_API_KEY!;
  const voiceId = process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM';
  const modelId = process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2';

  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'xi-api-key': apiKey,
      },
      body: JSON.stringify({
        text,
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
  await fs.writeFile(outputPath, audioBuffer);
}

async function synthesizeWithEdgeTts(text: string, outputPath: string): Promise<void> {
  const tts = new MsEdgeTTS();
  const voice = selectEdgeVoice(text);
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

  const outputDir = path.dirname(outputPath);
  const { audioFilePath } = await tts.toFile(outputDir, text);
  if (path.resolve(audioFilePath) !== path.resolve(outputPath)) {
    await fs.rename(audioFilePath, outputPath);
  }
}

/**
 * Synthesizes speech audio (`.mp3`) using ElevenLabs if configured, otherwise Edge-TTS.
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
  const provider = getAvailableTtsProvider();

  if (provider === 'elevenlabs') {
    await synthesizeWithElevenLabs(cleanText, outputPath);
  } else {
    await synthesizeWithEdgeTts(cleanText, outputPath);
  }

  return {
    filePath: outputPath,
    provider,
  };
}
