import {
  DEFAULT_GLOBAL_IMAGE_BRAIN,
  getActiveGlobalImageBrain,
  getActiveGlobalTextBrain,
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

/**
 * Normalizes AI-generated social post captions into clean plain text suitable for
 * Facebook/LinkedIn/Instagram editors: unescapes literal `\n` sequences, removes
 * Markdown asterisks (`**title**`) and `###` headings, and turns `* bullet` into `• bullet`.
 */
export function sanitizeSocialPlainText(raw: string): string {
  if (!raw) return '';
  let text = raw
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '  ')
    .replace(/\r\n/g, '\n');

  // Remove markdown headings (### Title -> Title)
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');

  // Convert markdown star/hyphen list markers at line start to clean bullets
  text = text.replace(/^[ \t]*\*[ \t]+/gm, '• ');

  // Remove markdown bold/underline markers (**text**, __text__, or stray **)
  text = text
    .replace(/\*\*([^\n*][^*\n]*?)\*\*/g, '$1')
    .replace(/__([^\n_][^_\n]*?)__/g, '$1')
    .replace(/\*\*/g, '');

  // Remove wrapping single *emphasis* pairs while leaving spaced punctuation untouched
  text = text.replace(/(^|\s)\*([^*\n]+?)\*(?=\s|[.,!?:;]|$)/gm, '$1$2');

  // Collapse 3+ consecutive newlines and trailing line spaces
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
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

/**
 * Returns the active Global Image Brain guideline cleanly without forcing unrelated random scenes.
 * Automatically upgrades the retired 84-archetype preset string if still passed in from legacy config.
 */
export function selectRotatedGlobalImageBrainSlice(
  fullBrain: string,
  _postType: PostType,
): string {
  const trimmed = fullBrain.trim();
  if (!trimmed || trimmed.includes('=== BATCH 1: VISUAL ARCHETYPE LIBRARY')) {
    return DEFAULT_GLOBAL_IMAGE_BRAIN;
  }
  return trimmed;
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
  instructions?: string;
  visualStyle?: string;
}): Promise<GeneratedPostPlan> {
  const baseBrainPrompt = buildSystemPrompt(params.brainContent);
  const rawGlobalTextBrain =
    params.postType === 'Text' ? await getActiveGlobalTextBrain() : '';
  const rawGlobalImageBrain =
    params.postType !== 'Text' ? await getActiveGlobalImageBrain() : '';
  const globalImageBrain = rawGlobalImageBrain
    ? selectRotatedGlobalImageBrainSlice(rawGlobalImageBrain, params.postType)
    : '';
  const systemPrompt = globalImageBrain
    ? [
        baseBrainPrompt,
        '',
        '---',
        'GLOBAL DEFAULT IMAGE & VISUAL BRAIN (ASSISTIVE TOPIC-FIRST BASELINE):',
        '- Apply these defaults when generating `imagePrompt` (Image / Story) or `scenes[].visualPrompt` (Carousel / Reel / Long_Video).',
        '- STRICT PRIORITY RULE: The Client Workspace AI Brain above ALWAYS takes priority. NEVER override any client-specific colors, style, subjects, framing, or visual instructions.',
        '- TOPIC-FIRST RULE: Ground every single visual scene directly in the exact Post_Topic. Choose props, people, emotion, lighting, and setting that genuinely match that topic rather than inventing unrelated objects.',
        '- NO UNSOLICITED WOMEN RULE: Do NOT depict women or girls randomly unless explicitly requested in the Post_Topic, Additional Instructions, or Client Workspace AI Brain (explicit user/client instructions always take priority). Otherwise use men, cropped neutral hands/props, or pure object/workspace compositions.',
        '- STRICTLY NO PIG OR PIGGY-BANK RULE: NEVER depict pigs, hogs, piglets, swine, or pig-shaped piggy-bank icons/illustrations. For saving money or education funds, depict glass coin jars, gold coins, safe boxes, books, graduation caps, or banking visuals instead.',
        '- AUDIENCE FIT RULE: Whenever the scene includes people, currency, clothing, or everyday settings, naturally adapt them to the Client Workspace AI Brain target audience (unless client rules state otherwise).',
        globalImageBrain,
      ].join('\n')
    : rawGlobalTextBrain
      ? [
          baseBrainPrompt,
          '',
          '---',
          'GLOBAL DEFAULT TEXT POST AI BRAIN (ASSISTIVE STRUCTURE & DEPTH BASELINE):',
          '- Apply these formatting & depth defaults when writing the social `caption` for Text posts.',
          '- STRICT PRIORITY RULE: The Client Workspace AI Brain above ALWAYS takes priority. NEVER override any client-specific brand voice, language, topic restrictions, or formatting rules.',
          rawGlobalTextBrain,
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
      : 'Important: write "imagePrompt"/"visualPrompt" purely in concise descriptive English describing a clean photograph, 3D illustration, or visual scene ONLY (no Bengali/non-Latin letters, no text, numbers, tables, charts, or watermarks inside the image). Strictly avoid any pig or piggy-bank icons (use glass coin jars, gold coins, safe boxes, or books for savings), and do NOT include women or girls unless explicitly requested by the user/topic. For "headline", write a punchy 4-8 word cover title in the same language as the caption (no hashtags, no emojis).';

  const textFormattingRule =
    'Formatting rule: output clean plain social text inside "caption" — NEVER use Markdown asterisks (**bold** or *bullets*), underscores (__), or ### headings. Use real paragraph breaks and clean bullets (• or ✅) or numbers (১., ২., ৩.).';

  const extraInstructions = params.instructions?.trim()
    ? `Additional User Visual/Content Instructions: ${params.instructions.trim()}`
    : '';
  const styleLine = params.visualStyle?.trim()
    ? `Preferred Visual Style: ${params.visualStyle.trim()}`
    : '';

  const userPrompt = [
    `Post_Type: ${params.postType}`,
    `Post_Topic: ${params.topic}`,
    extraInstructions,
    styleLine,
    visualRule,
    textFormattingRule,
    '',
    'Return valid JSON only (use standard JSON line breaks, never literal \\\\n text, no extra wrapper text):',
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

  const cleanCaption = sanitizeSocialPlainText(parsed.caption);
  if (!cleanCaption) {
    throw new Error('LLM output did not include valid caption text');
  }

  return {
    ...parsed,
    caption: cleanCaption,
    ...(typeof parsed.headline === 'string'
      ? { headline: sanitizeSocialPlainText(parsed.headline) }
      : {}),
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

export interface ReelSlideScriptItem {
  narration: string;
  visualPrompt: string;
  durationSec: number;
}

export interface ReelVoiceScriptDraft {
  caption: string;
  voiceoverScript: string;
  scenes: ReelSlideScriptItem[];
}

function normalizeReelScenes(
  rawScenes: Array<{ narration?: string; visualPrompt?: string; durationSec?: number }> | undefined,
  topic: string,
  fallbackNarration: string,
): ReelSlideScriptItem[] {
  const validScenes = (rawScenes || [])
    .map((s) => ({
      narration: sanitizeSocialPlainText(typeof s.narration === 'string' ? s.narration : ''),
      visualPrompt:
        typeof s.visualPrompt === 'string' && s.visualPrompt.trim()
          ? s.visualPrompt.trim()
          : buildSafeVisualFallbackPrompt(topic),
      durationSec:
        typeof s.durationSec === 'number' && Number.isFinite(s.durationSec)
          ? Math.min(20, Math.max(3, Math.round(s.durationSec)))
          : 6,
    }))
    .filter((s) => Boolean(s.visualPrompt));

  if (validScenes.length === 0) {
    return [
      {
        narration: sanitizeSocialPlainText(fallbackNarration),
        visualPrompt: buildSafeVisualFallbackPrompt(topic),
        durationSec: 8,
      },
    ];
  }

  return validScenes.slice(0, 8);
}

async function buildReelStoryboardSystemPrompt(brainContent: string): Promise<string> {
  const baseBrain = buildSystemPrompt(brainContent);
  const rawGlobalImageBrain = await getActiveGlobalImageBrain();
  const globalImageBrain = rawGlobalImageBrain
    ? selectRotatedGlobalImageBrainSlice(rawGlobalImageBrain, 'Reel')
    : '';

  return [
    baseBrain,
    '',
    '---',
    'REEL VISUAL STORYBOARD RULES:',
    '- STRICT PRIORITY RULE: Client Workspace AI Brain always takes priority.',
    '- VOICE-SYNCED SLIDES: Split `voiceoverScript` sequentially into ordered slides so every slide visual directly illustrates the exact spoken lines during that slide.',
    '- NO UNSOLICITED WOMEN RULE: Do NOT depict women or girls randomly unless explicitly requested in the Post_Topic, Additional Instructions, or Client Workspace AI Brain.',
    '- STRICTLY NO PIG OR PIGGY-BANK RULE: NEVER output pigs, hogs, piglets, or piggy-bank icons. For savings or education funds, use clear glass coin jars, gold coins, safe boxes, graduation caps, or banking visuals.',
    '- ENGLISH VISUAL PROMPT ONLY: Write each `visualPrompt` purely in concise descriptive English for a vertical 9:16 image (strictly no text, no letters, no numbers, no watermarks inside the artwork).',
    ...(globalImageBrain ? [globalImageBrain] : []),
  ].join('\n');
}

/**
 * Step 1 of Reel Studio (One-Shot): generates spoken voiceover script, social caption,
 * AND initial sequential visual slide scripts in a single fast LLM call.
 */
export async function generateReelVoiceScript(params: {
  brainContent: string;
  topic: string;
  instructions?: string;
  slideCount?: number;
}): Promise<ReelVoiceScriptDraft> {
  const systemPrompt = await buildReelStoryboardSystemPrompt(params.brainContent);
  const count = Math.min(8, Math.max(2, Math.round(params.slideCount || 4)));
  const userPrompt = [
    `Task: Write a short vertical Reel video (25-40 seconds spoken, ${count} visual slides): the spoken voiceover script, clean social caption, and ordered sequential slides.`,
    `Post_Topic: ${params.topic.trim()}`,
    `Target Slide Count: ${count}`,
    params.instructions?.trim()
      ? `Additional User Instructions: ${params.instructions.trim()}`
      : '',
    '- VOICEOVER RULES: Write `voiceoverScript` in natural spoken language matching the Client Workspace AI Brain (smooth conversational rhythm, crisp short sentences, strictly NO hashtags, NO emojis, NO bullet stars, and NO markdown formatting).',
    '- CAPTION RULES: Write clean plain-text `caption` (with 4-6 relevant hashtags at bottom, NO markdown **asterisks**).',
    `- SCENES RULES: Break \`voiceoverScript\` in exact spoken order across ${count} slides; concatenate cleanly back to the voiceover with a matching English \`visualPrompt\` per slide.`,
    '',
    'Return valid JSON only:',
    '{"caption": "...", "voiceoverScript": "...", "scenes": [{"narration": "...", "visualPrompt": "...", "durationSec": 7}]}',
  ]
    .filter(Boolean)
    .join('\n');

  const { content } = await runTextCompletion([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]);

  let parsed: {
    caption?: string;
    voiceoverScript?: string;
    scenes?: Array<{ narration?: string; visualPrompt?: string; durationSec?: number }>;
  };
  try {
    parsed = parseJsonObject<typeof parsed>(content);
  } catch {
    const recovered = recoverPostPlanFromRaw(content, 'Reel', params.topic);
    parsed = {
      caption: recovered.caption,
      voiceoverScript: recovered.voiceoverScript || recovered.caption,
      scenes: recovered.scenes,
    };
  }

  const caption = sanitizeSocialPlainText(parsed.caption || params.topic);
  const voiceoverScript = sanitizeSocialPlainText(
    parsed.voiceoverScript || parsed.caption || params.topic,
  )
    .replace(/#[^\s#]+/g, '')
    .replace(/\s+\n/g, '\n')
    .trim();

  return {
    caption,
    voiceoverScript,
    scenes: normalizeReelScenes(parsed.scenes, params.topic, voiceoverScript),
  };
}

/**
 * Step 2 of Reel Studio: re-syncs the finalized voiceover script into ordered visual slides
 * whenever the user edits the spoken voiceover or changes slide count.
 */
export async function generateReelSlidePlanFromVoice(params: {
  brainContent: string;
  topic: string;
  voiceoverScript: string;
  slideCount?: number;
  instructions?: string;
}): Promise<ReelSlideScriptItem[]> {
  const systemPrompt = await buildReelStoryboardSystemPrompt(params.brainContent);

  const count = Math.min(8, Math.max(2, Math.round(params.slideCount || 4)));
  const userPrompt = [
    `Post_Topic: ${params.topic.trim()}`,
    `Target Slide Count: ${count}`,
    params.instructions?.trim()
      ? `Additional Visual Instructions: ${params.instructions.trim()}`
      : '',
    `Voiceover_Script:\n${params.voiceoverScript.trim()}`,
    '',
    'Return ONLY valid JSON with this exact shape:',
    '{"scenes": [{"narration": "...", "visualPrompt": "...", "durationSec": 6}]}',
  ]
    .filter(Boolean)
    .join('\n');

  const { content } = await runTextCompletion([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]);

  const parsed = parseJsonObject<{
    scenes?: Array<{ narration?: string; visualPrompt?: string; durationSec?: number }>;
  }>(content);

  return normalizeReelScenes(parsed.scenes, params.topic, params.voiceoverScript);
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
