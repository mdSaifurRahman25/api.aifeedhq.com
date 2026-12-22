import { AppError } from '../../core/errors.js';

export interface GeminiSttSceneSuggestion {
  headline: string;
  visualPrompt: string;
  narration: string;
  durationSec: number;
}

export interface GeminiSttResult {
  transcript: string;
  suggestedCaption: string;
  scenes: GeminiSttSceneSuggestion[];
  model: string;
  provider: 'gemini' | 'openrouter';
  estimatedCostUsd: number;
}

function getGeminiSttModels(): string[] {
  const configured = process.env.GEMINI_STT_MODEL?.trim();
  const safeConfigured =
    configured && !/^gemini-1\.|^gemini-2\.0-/i.test(configured) ? configured : undefined;
  const list = [
    safeConfigured,
    'gemini-3.0-flash',
    'gemini-3-flash-preview',
    'gemini-2.5-flash',
    'gemini-3.5-flash-lite',
  ].filter((m): m is string => Boolean(m));
  return Array.from(new Set(list));
}

function getOpenRouterAudioModels(): string[] {
  const configured = process.env.OPENROUTER_STT_MODEL?.trim();
  const list = [
    configured,
    'google/gemini-3-flash-preview',
    'google/gemini-2.5-flash',
    'google/gemini-2.5-flash-lite',
  ].filter((m): m is string => Boolean(m));
  return Array.from(new Set(list));
}

function resolveAudioFormat(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('m4a') || lower.includes('mp4')) return 'm4a';
  if (lower.includes('flac')) return 'flac';
  return 'mp3';
}

function parseSttJsonOutput(params: {
  rawText: string;
  topic?: string;
  model: string;
  provider: 'gemini' | 'openrouter';
  totalTokens: number;
}): GeminiSttResult | null {
  const parsed = JSON.parse(stripJsonFences(params.rawText)) as {
    transcript?: string;
    suggestedCaption?: string;
    scenes?: Array<Partial<GeminiSttSceneSuggestion>>;
  };

  const transcript = (parsed.transcript || '').trim();
  if (!transcript) return null;

  const scenes: GeminiSttSceneSuggestion[] = Array.isArray(parsed.scenes)
    ? parsed.scenes
        .map((sc, idx) => ({
          headline: String(sc.headline || `${params.topic || 'Scene'} ${idx + 1}`).trim(),
          visualPrompt: String(
            sc.visualPrompt || sc.narration || params.topic || 'Visual scene',
          ).trim(),
          narration: String(sc.narration || '').trim(),
          durationSec: Math.max(2, Math.min(60, Number(sc.durationSec) || 5)),
        }))
        .slice(0, 15)
    : [];

  const estimatedCostUsd =
    Math.round(params.totalTokens * 0.0000003 * 1_000_000) / 1_000_000;

  return {
    transcript,
    suggestedCaption: (parsed.suggestedCaption || transcript).trim(),
    scenes,
    model: params.model,
    provider: params.provider,
    estimatedCostUsd: Math.max(0.0003, estimatedCostUsd),
  };
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```$/i, '')
      .trim();
  }
  return trimmed;
}

export async function transcribeAudioWithGemini(params: {
  audioBuffer: Buffer;
  mimeType?: string;
  topic?: string;
  isLongVideo?: boolean;
}): Promise<GeminiSttResult> {
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim();
  const openRouterApiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!geminiApiKey && !openRouterApiKey) {
    throw new AppError(
      'GEMINI_API_KEY or OPENROUTER_API_KEY is required on the server to transcribe recorded voice audio.',
      400,
      'VALIDATION_ERROR',
    );
  }

  const cleanMime = (params.mimeType || 'audio/mp3').split(';')[0].trim() || 'audio/mp3';
  const audioFormat = resolveAudioFormat(cleanMime);
  const base64Audio = params.audioBuffer.toString('base64');
  const sceneCountHint = params.isLongVideo ? '6 to 10' : '3 to 5';

  const prompt = [
    `Listen carefully to this spoken voiceover recording${params.topic ? ` for the topic "${params.topic}"` : ''}.`,
    '1. Transcribe EVERY spoken word accurately in the exact original language spoken (Bengali, English, or Banglish). Keep natural punctuation.',
    '2. Write an engaging plain-text social media caption (with relevant hashtags at the bottom, NO markdown **asterisks**) summarizing the voiceover.',
    `3. Break the voiceover chronologically into ${sceneCountHint} visual scene segments ("headline": short 3-6 word overlay text, "visualPrompt": vivid English scene description for AI image/2D visual matching what is being spoken, "narration": the spoken snippet for that scene, "durationSec": approximate seconds).`,
    '',
    'Return ONLY valid JSON matching:',
    '{"transcript": "...", "suggestedCaption": "...", "scenes": [{"headline": "...", "visualPrompt": "...", "narration": "...", "durationSec": 6}]}',
  ].join('\n');

  const failures: string[] = [];

  if (geminiApiKey) {
    for (const model of getGeminiSttModels()) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiApiKey)}`;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    inline_data: {
                      mime_type: cleanMime,
                      data: base64Audio,
                    },
                  },
                  { text: prompt },
                ],
              },
            ],
            generationConfig: {
              temperature: 0.2,
              responseMimeType: 'application/json',
            },
          }),
          signal: AbortSignal.timeout(90_000),
        });

        if (!res.ok) {
          const errText = await res.text();
          failures.push(`gemini:${model} (${res.status}): ${errText.slice(0, 180)}`);
          continue;
        }

        const payload = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
        };
        const rawText = payload.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('')
          .trim();
        if (!rawText) {
          failures.push(`gemini:${model}: empty output`);
          continue;
        }

        const totalTokens =
          (payload.usageMetadata?.promptTokenCount || 800) +
          (payload.usageMetadata?.candidatesTokenCount || 300);
        const result = parseSttJsonOutput({
          rawText,
          topic: params.topic,
          model,
          provider: 'gemini',
          totalTokens,
        });
        if (!result) {
          failures.push(`gemini:${model}: empty transcript`);
          continue;
        }
        return result;
      } catch (err) {
        failures.push(`gemini:${model}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Fallback to OpenRouter multimodal audio models when direct Gemini fails or is absent
  if (openRouterApiKey) {
    for (const model of getOpenRouterAudioModels()) {
      try {
        const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${openRouterApiKey}`,
            'X-Title': 'AIFeedHQ',
          },
          body: JSON.stringify({
            model,
            temperature: 0.2,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  {
                    type: 'input_audio',
                    input_audio: {
                      data: base64Audio,
                      format: audioFormat,
                    },
                  },
                ],
              },
            ],
          }),
          signal: AbortSignal.timeout(90_000),
        });

        if (!res.ok) {
          const errText = await res.text();
          failures.push(`openrouter:${model} (${res.status}): ${errText.slice(0, 180)}`);
          continue;
        }

        const payload = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { total_tokens?: number };
        };
        const rawText = payload.choices?.[0]?.message?.content?.trim();
        if (!rawText) {
          failures.push(`openrouter:${model}: empty output`);
          continue;
        }

        const totalTokens = payload.usage?.total_tokens || 1100;
        const result = parseSttJsonOutput({
          rawText,
          topic: params.topic,
          model,
          provider: 'openrouter',
          totalTokens,
        });
        if (!result) {
          failures.push(`openrouter:${model}: empty transcript`);
          continue;
        }
        return result;
      } catch (err) {
        failures.push(`openrouter:${model}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  throw new AppError(
    `Voice transcription failed across all configured providers: ${failures.join(' | ') || 'Unknown STT error'}`,
    502,
    'UPSTREAM_PROVIDER_ERROR',
  );
}
