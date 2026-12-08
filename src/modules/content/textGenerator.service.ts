import crypto from 'node:crypto';
import {
  getActiveGlobalImageBrain,
  getActiveTextModels,
} from '../admin/platformSettings.service.js';
import { PostType } from '../posts/posts.model.js';

export type TextProvider = 'openrouter' | 'deepseek' | 'gemini';

export interface VideoScenePlan {
  visualPrompt: string;
  narration: string;
  durationSec: number;
}

export interface GeneratedPostPlan {
  caption: string;
  headline?: string;
  imagePrompt?: string;
  voiceoverScript?: string;
  scenes?: VideoScenePlan[];
  provider: TextProvider;
  model?: string;
}

export class AiConfigError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'AiConfigError';
    this.statusCode = statusCode;
  }
}

/**
 * Returns the active LLM provider based on `AI_TEXT_PROVIDER` or configured API keys.
 */
export function getAvailableTextProvider(): TextProvider | null {
  const preferred = process.env.AI_TEXT_PROVIDER?.trim().toLowerCase();
  if (preferred === 'openrouter' && process.env.OPENROUTER_API_KEY) return 'openrouter';
  if (preferred === 'deepseek' && process.env.DEEPSEEK_API_KEY) return 'deepseek';
  if (preferred === 'gemini' && process.env.GEMINI_API_KEY) return 'gemini';

  if (process.env.OPENROUTER_API_KEY) return 'openrouter';
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.DEEPSEEK_API_KEY) return 'deepseek';
  return null;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

async function callOpenAiCompatible(
  url: string,
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  extraHeaders: Record<string, string> = {},
): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.7,
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`LLM API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content?.trim();
  if (!content) {
    throw new Error('LLM API returned an empty completion');
  }
  return content;
}

async function callGemini(messages: ChatMessage[]): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY!;
  const model = process.env.GEMINI_TEXT_MODEL || 'gemini-2.5-flash';
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');

  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents,
      generationConfig: { temperature: 0.7 },
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = data.candidates?.[0]?.content?.parts
    ?.map((p) => p.text || '')
    .join('')
    .trim();

  if (!text) {
    throw new Error('Gemini API returned an empty response');
  }
  return text;
}

async function runTextCompletion(
  messages: ChatMessage[],
): Promise<{ content: string; provider: TextProvider; model: string }> {
  const provider = getAvailableTextProvider();
  if (!provider) {
    throw new AiConfigError(
      'No AI text API key is configured. Set OPENROUTER_API_KEY, GEMINI_API_KEY, or DEEPSEEK_API_KEY in backend/.env.',
      400,
    );
  }

  if (provider === 'openrouter') {
    const activeModels = await getActiveTextModels();
    const candidates = activeModels
      .map((m) => m.id)
      .filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

    let lastErr: unknown;
    for (const model of candidates) {
      try {
        const content = await callOpenAiCompatible(
          'https://openrouter.ai/api/v1/chat/completions',
          process.env.OPENROUTER_API_KEY!,
          model,
          messages,
          { 'X-Title': 'AIFeedHQ' },
        );
        return { content, provider, model };
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        // Stop immediately on auth errors (401/403); fall back to next model on 404/429/5xx.
        if (
          msg.includes('LLM API error (401)') ||
          msg.includes('LLM API error (403)')
        ) {
          throw err;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('OpenRouter models unavailable');
  }

  if (provider === 'deepseek') {
    const model = process.env.DEEPSEEK_MODEL || 'deepseek-chat';
    const content = await callOpenAiCompatible(
      'https://api.deepseek.com/chat/completions',
      process.env.DEEPSEEK_API_KEY!,
      model,
      messages,
    );
    return { content, provider, model };
  }

  const geminiModel = process.env.GEMINI_TEXT_MODEL || 'gemini-2.0-flash';
  const content = await callGemini(messages);
  return { content, provider, model: geminiModel };
}

function parseJsonObject<T>(raw: string): T {
  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  const jsonSlice = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;
  return JSON.parse(jsonSlice) as T;
}

function buildSafeVisualFallbackPrompt(topic: string): string {
  const asciiOnly = topic
    .replace(/[\u0980-\u09FF\u0900-\u097F\u0600-\u06FF\u4E00-\u9FFF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const subject = asciiOnly.length >= 4 ? asciiOnly : 'modern business and finance growth';
  return `Clean modern editorial photography and subtle 3D visual metaphor representing ${subject}, crisp studio lighting, high contrast, strictly no text, no words, no letters, no numbers, no charts, no watermark`;
}

function recoverPostPlanFromRaw(
  raw: string,
  postType: PostType,
  topic: string,
): Omit<GeneratedPostPlan, 'provider'> {
  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  // Recover "caption" when the model returned JSON with unescaped newlines/quotes
  const captionMatch = cleaned.match(/"caption"\s*:\s*"([\s\S]*?)"(?=\s*(?:,\s*"[a-zA-Z_]+"|\s*}))/);
  const extractedCaption = captionMatch
    ? captionMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim()
    : cleaned;

  if (!extractedCaption) {
    throw new Error('LLM output did not include a valid "caption" field');
  }

  const headlineMatch = cleaned.match(/"headline"\s*:\s*"([\s\S]*?)"(?=\s*(?:,\s*"[a-zA-Z_]+"|\s*}))/);
  const extractedHeadline = headlineMatch
    ? headlineMatch[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').trim()
    : topic.replace(/#[^\s#]+/g, ' ').replace(/\s+/g, ' ').trim();

  const visualPrompt = buildSafeVisualFallbackPrompt(topic);

  if (postType === 'Image') {
    return {
      caption: extractedCaption,
      headline: extractedHeadline,
      imagePrompt: visualPrompt,
    };
  }
  if (postType === 'Story') {
    return {
      caption: extractedCaption,
      headline: extractedHeadline,
      imagePrompt: visualPrompt,
      voiceoverScript: extractedCaption,
    };
  }
  if (postType === 'Reel' || postType === 'Long_Video' || postType === 'Carousel') {
    return {
      caption: extractedCaption,
      headline: extractedHeadline,
      voiceoverScript: extractedCaption,
      scenes: [{ visualPrompt, narration: extractedCaption, durationSec: 5 }],
    };
  }
  return { caption: extractedCaption };
}

const RECENT_PRIMARY_ARCHETYPES: string[] = [];
const MAX_RECENT_ARCHETYPES = 16;

function shuffleWithCrypto<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Selects a non-repeating rotated subset of Visual Archetypes from the Global Image AI Brain
 * so LLMs cannot default to item #1 ("SOFT-GRADIENT 3D HERO") on consecutive posts.
 * Passes short or non-numbered custom admin prompts through unchanged.
 */
export function selectRotatedGlobalImageBrainSlice(
  fullBrain: string,
  postType: PostType,
): string {
  const lines = fullBrain.split(/\r?\n/);
  const archetypeLines = lines.filter((line) => /^\d+\.\s+/.test(line.trim()));

  if (archetypeLines.length < 6) {
    return fullBrain;
  }

  const rulesIndex = lines.findIndex((line) =>
    /^===\s*GLOBAL FORMAT\s*&\s*QUALITY RULES\s*===/i.test(line.trim()),
  );
  const rulesSection =
    rulesIndex >= 0 ? lines.slice(rulesIndex).join('\n').trim() : '';

  const recentSet = new Set(RECENT_PRIMARY_ARCHETYPES);
  const freshPool = archetypeLines.filter((line) => !recentSet.has(line.trim()));
  const primaryPool = freshPool.length > 0 ? freshPool : archetypeLines;

  const primaryLine =
    primaryPool[crypto.randomInt(0, primaryPool.length)].trim();
  RECENT_PRIMARY_ARCHETYPES.push(primaryLine);
  if (RECENT_PRIMARY_ARCHETYPES.length > MAX_RECENT_ARCHETYPES) {
    RECENT_PRIMARY_ARCHETYPES.shift();
  }

  const altDesired =
    postType === 'Carousel' || postType === 'Reel' || postType === 'Long_Video'
      ? 4
      : 3;
  const remaining = shuffleWithCrypto(
    archetypeLines
      .map((l) => l.trim())
      .filter((l) => l !== primaryLine),
  );
  const selectedAlts = remaining.slice(0, altDesired);

  return [
    'ASSIGNED PRIMARY VISUAL ARCHETYPE FOR THIS POST (use this exact lighting, camera, color palette & composition unless Client Workspace AI Brain explicitly specifies another visual style):',
    `>> ${primaryLine}`,
    '',
    postType === 'Carousel' || postType === 'Reel' || postType === 'Long_Video'
      ? 'ROTATED SCENE VARIATION ARCHETYPES (vary scenes across these distinct looks):'
      : 'ALTERNATIVE ROTATED ARCHETYPES (only if topic strictly fits better than primary):',
    ...selectedAlts,
    ...(rulesSection ? ['', rulesSection] : []),
  ].join('\n');
}

function buildSystemPrompt(brainContent: string): string {
  const trimmed = brainContent.trim();
  if (!trimmed) {
    throw new AiConfigError(
      'Workspace AI Brain content is empty. Write your AI Brain in Channels & Settings before generating content.',
      400,
    );
  }
  return trimmed;
}

/**
 * Generates structured Facebook post content (caption, image prompt, and/or video scenes)
 * strictly governed by the live Workspace AI Brain.
 */
export async function generatePostPlan(params: {
  brainContent: string;
  postType: PostType;
  topic: string;
}): Promise<GeneratedPostPlan> {
  const baseBrainPrompt = buildSystemPrompt(params.brainContent);
  const rawGlobalImageBrain =
    params.postType !== 'Text' ? await getActiveGlobalImageBrain() : '';
  const globalImageBrain = rawGlobalImageBrain
    ? selectRotatedGlobalImageBrainSlice(rawGlobalImageBrain, params.postType)
    : '';
  const varietySeed = crypto.randomInt(100, 999);
  const systemPrompt = globalImageBrain
    ? [
        baseBrainPrompt,
        '',
        '---',
        'GLOBAL DEFAULT IMAGE & VISUAL BRAIN (ASSISTIVE BASELINE ONLY):',
        '- Apply these defaults when generating `imagePrompt` (Image / Story) or `scenes[].visualPrompt` (Carousel / Reel / Long_Video).',
        '- STRICT PRIORITY RULE: The Client Workspace AI Brain above ALWAYS takes priority. NEVER override any client-specific colors, style, subjects, framing, or visual instructions; use the assigned visual archetype below whenever the client did not specify an explicit visual layout.',
        '- AUDIENCE FIT RULE: Whenever the scene includes people, currency, clothing, or everyday settings, naturally adapt them to the Client Workspace AI Brain target audience (unless client rules state otherwise).',
        `- VISUAL VARIETY MANDATE (Seed #${varietySeed}): Do NOT fall back to generic white/pastel 3D icon templates unless explicitly requested by the client or assigned below. Commit fully to the visual environment, lighting, camera angle, and textures of the assigned archetype.`,
        globalImageBrain,
      ].join('\n')
    : baseBrainPrompt;

  const schemaHintByType: Record<PostType, string> = {
    Text: '{"caption": "..."}',
    Image: '{"caption": "...", "headline": "...", "imagePrompt": "..."}',
    Carousel:
      '{"caption": "...", "headline": "...", "scenes": [{"visualPrompt": "...", "narration": "...", "durationSec": 4}]}',
    Reel: '{"caption": "...", "voiceoverScript": "...", "scenes": [{"visualPrompt": "...", "narration": "...", "durationSec": 5}]}',
    Story: '{"caption": "...", "headline": "...", "imagePrompt": "...", "voiceoverScript": "..."}',
    Long_Video:
      '{"caption": "...", "voiceoverScript": "...", "scenes": [{"visualPrompt": "...", "narration": "...", "durationSec": 8}]}',
  };

  const visualRule =
    params.postType === 'Text'
      ? ''
      : 'Important: write "imagePrompt"/"visualPrompt" purely in concise descriptive English describing a clean photograph, 3D illustration, or visual scene ONLY (no Bengali/non-Latin letters, no text, numbers, tables, charts, or watermarks inside the image). For "headline", write a punchy 4-8 word cover title in the same language as the caption (no hashtags, no emojis).';

  const userPrompt = [
    `Post_Type: ${params.postType}`,
    `Post_Topic: ${params.topic}`,
    visualRule,
    '',
    'Return strictly valid single-line JSON (escape line breaks as \\n inside strings, no extra wrapper text):',
    schemaHintByType[params.postType],
  ]
    .filter(Boolean)
    .join('\n');

  const { content, provider, model } = await runTextCompletion([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]);

  let parsed: Omit<GeneratedPostPlan, 'provider'>;
  try {
    parsed = parseJsonObject<Omit<GeneratedPostPlan, 'provider'>>(content);
  } catch {
    parsed = recoverPostPlanFromRaw(content, params.postType, params.topic);
  }

  if (!parsed.caption || typeof parsed.caption !== 'string') {
    throw new Error('LLM output did not include a valid "caption" field');
  }

  return {
    ...parsed,
    provider,
    model,
  };
}

/**
 * Generates a comment auto-reply governed by the live Google Doc AI Brain.
 */
export async function generateCommentReply(params: {
  brainContent: string;
  postCaption: string;
  commentText: string;
  commenterName?: string;
}): Promise<string> {
  const systemPrompt = buildSystemPrompt(params.brainContent);
  const userPrompt = [
    'Event: Facebook Page Post Comment',
    params.commenterName ? `Commenter: ${params.commenterName}` : '',
    params.postCaption ? `Post Caption: ${params.postCaption}` : '',
    `User Comment: ${params.commentText}`,
    '',
    'Return only the final reply text.',
  ]
    .filter(Boolean)
    .join('\n');

  const { content } = await runTextCompletion([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]);

  return content;
}

/**
 * Generates a Messenger DM reply using conversation history and the live Google Doc AI Brain.
 */
export async function generateInboxReply(params: {
  brainContent: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  userMessage: string;
  senderName?: string;
}): Promise<string> {
  const systemPrompt = buildSystemPrompt(params.brainContent);
  const recentHistory: ChatMessage[] = params.history.slice(-10).map((turn) => ({
    role: turn.role,
    content: turn.content,
  }));

  const currentMessage = params.senderName
    ? `[Messenger User: ${params.senderName}] ${params.userMessage}`
    : params.userMessage;

  const { content } = await runTextCompletion([
    { role: 'system', content: systemPrompt },
    ...recentHistory,
    { role: 'user', content: currentMessage },
  ]);

  return content;
}

export interface AiBrainDraftInput {
  brandName: string;
  audience: string;
  topics: string;
  languageTone?: string;
  avoidRules?: string;
  extraNotes?: string;
}

/**
 * Generates a structured Markdown AI Brain document from user-supplied brand & audience details.
 */
export async function generateAiBrainDraft(input: AiBrainDraftInput): Promise<{
  content: string;
  provider: TextProvider;
  model: string;
}> {
  const brandName = input.brandName.trim();
  const audience = input.audience.trim();
  const topics = input.topics.trim();
  if (!brandName || !audience || !topics) {
    throw new AiConfigError(
      'Brand/Page Name, Target Audience, and Core Topics are required to generate an AI Brain.',
      400,
    );
  }

  const systemPrompt =
    'You are an expert social media strategist and prompt architect. Write a clear, structured Markdown AI Brain instruction manual for an automated social media AI engine. Include sections: 1. Brand Identity & Tone, 2. Target Audience, 3. Core Content Pillars & Guardrails, 4. Language & TTS-Friendly Voiceover Rules (remind the AI to avoid emojis, hashtags, and markdown symbols inside voiceoverScript), 5. Format Rules (Text, Image, Carousel, Reel, Story, Long_Video — remind visual prompts must be concise English with no embedded text), and 6. Comment & Messenger DM Auto-Reply Policy. Write the manual in the primary language requested by the user.';

  const userPrompt = [
    `Brand / Page Name: ${brandName}`,
    `Target Audience: ${audience}`,
    `Core Topics / Niche: ${topics}`,
    input.languageTone?.trim() ? `Language & Tone: ${input.languageTone.trim()}` : '',
    input.avoidRules?.trim() ? `Topics / Claims to Avoid: ${input.avoidRules.trim()}` : '',
    input.extraNotes?.trim() ? `Additional Notes: ${input.extraNotes.trim()}` : '',
    '',
    'Return only the final Markdown AI Brain document (no extra commentary outside the document).',
  ]
    .filter(Boolean)
    .join('\n');

  const { content, provider, model } = await runTextCompletion([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]);

  return {
    content: content.replace(/^```(?:markdown|md)?\s*/i, '').replace(/\s*```$/i, '').trim(),
    provider,
    model,
  };
}

export interface SuggestedTopicItem {
  postType: PostType;
  topic: string;
}

/**
 * Generates topic & format suggestions strictly aligned with the user's live AI Brain.
 */
export async function generateTopicSuggestionsFromBrain(params: {
  brainContent: string;
  count?: number;
  preferredTypes?: PostType[];
}): Promise<SuggestedTopicItem[]> {
  const systemPrompt = buildSystemPrompt(params.brainContent);
  const count = Math.min(14, Math.max(1, Math.round(params.count || 7)));
  const allowedTypes: PostType[] =
    params.preferredTypes && params.preferredTypes.length > 0
      ? params.preferredTypes
      : ['Text', 'Image', 'Reel', 'Story', 'Long_Video'];

  const userPrompt = [
    `Generate ${count} engaging, distinct social media post ideas strictly aligned with your brand instructions above.`,
    `Allowed postType values: ${allowedTypes.join(', ')}`,
    '',
    'Return ONLY a JSON object with this exact shape:',
    '{"items": [{"postType": "Reel", "topic": "..."}]}',
  ].join('\n');

  const { content } = await runTextCompletion([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]);

  const parsed = parseJsonObject<{
    items?: Array<{ postType?: string; topic?: string }>;
  }>(content);

  const validSet = new Set<PostType>([
    'Text',
    'Image',
    'Carousel',
    'Reel',
    'Story',
    'Long_Video',
  ]);
  const results: SuggestedTopicItem[] = [];
  for (const item of parsed.items || []) {
    const cleanTopic = typeof item.topic === 'string' ? item.topic.trim() : '';
    if (!cleanTopic) continue;
    const rawType = (item.postType || 'Text').trim() as PostType;
    const postType: PostType = validSet.has(rawType) ? rawType : allowedTypes[0] || 'Text';
    results.push({ postType, topic: cleanTopic });
  }

  if (results.length === 0) {
    throw new Error('AI did not return valid topic suggestions');
  }
  return results.slice(0, count);
}
