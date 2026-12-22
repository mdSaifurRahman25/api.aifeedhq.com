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
  estimatedCostUsd: number;
}

function getGeminiSttModels(): string[] {
  const configured = process.env.GEMINI_STT_MODEL?.trim();
  const list = [configured, 'gemini-2.5-flash', 'gemini-2.0-flash'].filter(
    (m): m is string => Boolean(m),
  );
  return Array.from(new Set(list));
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
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new AppError(
      'GEMINI_API_KEY is required on the server to transcribe recorded voice audio.',
      400,
      'VALIDATION_ERROR',
    );
  }

  const cleanMime = (params.mimeType || 'audio/mp3').split(';')[0].trim() || 'audio/mp3';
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

  const models = getGeminiSttModels();
  let lastError = 'Gemini audio transcription failed';

  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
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
        lastError = `Gemini STT error (${res.status}) [${model}]: ${errText.slice(0, 240)}`;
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
        lastError = `Gemini STT [${model}] returned empty output`;
        continue;
      }

      const parsed = JSON.parse(stripJsonFences(rawText)) as {
        transcript?: string;
        suggestedCaption?: string;
        scenes?: Array<Partial<GeminiSttSceneSuggestion>>;
      };

      const transcript = (parsed.transcript || '').trim();
      if (!transcript) {
        lastError = `Gemini STT [${model}] returned empty transcript`;
        continue;
      }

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

      const totalTokens =
        (payload.usageMetadata?.promptTokenCount || 800) +
        (payload.usageMetadata?.candidatesTokenCount || 300);
      const estimatedCostUsd = Math.round(totalTokens * 0.0000003 * 1_000_000) / 1_000_000;

      return {
        transcript,
        suggestedCaption: (parsed.suggestedCaption || transcript).trim(),
        scenes,
        model,
        estimatedCostUsd: Math.max(0.0003, estimatedCostUsd),
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new AppError(lastError, 502, 'UPSTREAM_PROVIDER_ERROR');
}
