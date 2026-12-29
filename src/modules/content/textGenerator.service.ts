import {
  DEFAULT_GLOBAL_IMAGE_BRAIN,
  getActiveGlobalImageBrain,
  getActiveGlobalTextBrain,
  getActiveTextModels,
} from '../admin/platformSettings.service.js';
import { PostType } from '../posts/posts.model.js';
import {
  buildFinanceScenePromptCatalog,
  isBuiltInFinanceSceneId,
  matchFinanceSceneForText,
  ReelSceneVisualEffect,
  VALID_SCENE_EFFECTS,
} from './financeLibrary.js';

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
  followUpComments?: string[];
  voiceoverScript?: string;
  scenes?: VideoScenePlan[];
  provider: TextProvider;
  model?: string;
}

export const FOLLOWUP_COMMENT_MIN = 2;
export const FOLLOWUP_COMMENT_MAX = 6;

const NATURAL_FOLLOWUP_COUNTS = [4, 3, 5, 2, 6, 3, 4, 5, 2, 4] as const;

export const THREAD_HOOK_ANGLES: readonly string[] = [
  'Mistake / Costly Trap Hook: Spotlight the #1 common mistake most people make here, then direct them into the comments below for the step-by-step fix.',
  'Numbered Blueprint Hook: Promise an ordered, practical roadmap (e.g. step-by-step sequence below that works only in order), and unpack each step across the comments.',
  'Myth vs Reality Hook: Challenge a widespread misconception in 1-2 crisp lines, then break down what actually works in the thread below.',
  'Curated Resource / Tool Vault Hook: Tease a tight shortlist of tools, checklists, or methods, and drop each item one-by-one inside the comments below.',
  'Mini Case Study / Real Turnaround Hook: Open with a concrete real-life shift or before/after outcome, then walk through the exact steps taken in Comments 1-N.',
  'Diagnostic / Red-Flag Checklist Hook: Ask whether the reader is seeing specific warning signs, and lay out each sign and fix across the comments.',
  'Side-by-Side Comparison Hook: Frame a common practical trade-off (Option A vs Option B), and unpack each breakdown cleanly in the comment thread.',
];

function stableSeedHash(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Resolves the requested follow-up comment count (`2..6`), or picks a natural non-uniform count
 * between 2 and 6 based on the topic so scheduled threads feel organic rather than robotic.
 */
export function resolveFollowUpCommentCount(
  pref?: number | 'auto' | null,
  seed = '',
): number {
  if (typeof pref === 'number' && Number.isFinite(pref) && pref >= FOLLOWUP_COMMENT_MIN) {
    return Math.min(FOLLOWUP_COMMENT_MAX, Math.round(pref));
  }
  const idx = stableSeedHash(seed.trim() || 'default-topic') % NATURAL_FOLLOWUP_COUNTS.length;
  return NATURAL_FOLLOWUP_COUNTS[idx];
}

export function selectThreadHookAngle(seed = ''): string {
  const idx = stableSeedHash(`hook:${seed.trim()}`) % THREAD_HOOK_ANGLES.length;
  return THREAD_HOOK_ANGLES[idx];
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

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

async function callOpenAiCompatible(
  url: string,
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  extraHeaders: Record<string, string> = {},
  timeoutMs = 45_000,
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
    signal: AbortSignal.timeout(timeoutMs),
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

async function callGemini(
  messages: ChatMessage[],
  timeoutMs = 45_000,
): Promise<{ content: string; model: string }> {
  const apiKey = process.env.GEMINI_API_KEY!.trim();
  const configured = process.env.GEMINI_TEXT_MODEL?.trim();
  const candidates = Array.from(
    new Set(
      [
        configured,
        'gemini-2.5-flash-lite',
        'gemini-2.5-flash',
        'gemini-3.0-flash',
      ].filter((m): m is string => Boolean(m)),
    ),
  );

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

  let lastErr: unknown;
  for (const model of candidates) {
    try {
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
        signal: AbortSignal.timeout(timeoutMs),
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
      return { content: text, model };
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Gemini models unavailable');
}

function resolveTextProviderOrder(): TextProvider[] {
  const available: TextProvider[] = [];
  if (process.env.OPENROUTER_API_KEY?.trim()) available.push('openrouter');
  if (process.env.GEMINI_API_KEY?.trim()) available.push('gemini');
  if (process.env.DEEPSEEK_API_KEY?.trim()) available.push('deepseek');

  const preferred = process.env.AI_TEXT_PROVIDER?.trim().toLowerCase() as TextProvider | undefined;
  if (preferred && available.includes(preferred)) {
    return [preferred, ...available.filter((p) => p !== preferred)];
  }
  // Default order: OpenRouter (affordable multi-model pool) -> Direct Gemini -> Direct DeepSeek
  return available;
}

export async function runTextCompletion(
  messages: ChatMessage[],
  options?: { timeoutMs?: number },
): Promise<{ content: string; provider: TextProvider; model: string }> {
  const providerOrder = resolveTextProviderOrder();
  const timeoutMs = options?.timeoutMs ?? 45_000;
  if (providerOrder.length === 0) {
    throw new AiConfigError(
      'No AI text API key is configured. Set OPENROUTER_API_KEY, GEMINI_API_KEY, or DEEPSEEK_API_KEY in backend/.env.',
      400,
    );
  }

  let lastErr: unknown;

  for (const provider of providerOrder) {
    try {
      if (provider === 'openrouter') {
        const activeModels = await getActiveTextModels();
        const candidates = activeModels
          .map((m) => m.id)
          .filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

        for (const model of candidates) {
          try {
            const content = await callOpenAiCompatible(
              'https://openrouter.ai/api/v1/chat/completions',
              process.env.OPENROUTER_API_KEY!.trim(),
              model,
              messages,
              { 'X-Title': 'AIFeedHQ' },
              timeoutMs,
            );
            return { content, provider, model };
          } catch (err) {
            lastErr = err;
            const msg = err instanceof Error ? err.message : String(err);
            // If OpenRouter auth/billing fails (401/402/403), immediately fail over to next provider (Direct Gemini).
            if (
              msg.includes('LLM API error (401)') ||
              msg.includes('LLM API error (402)') ||
              msg.includes('LLM API error (403)')
            ) {
              break;
            }
          }
        }
      } else if (provider === 'gemini') {
        const gem = await callGemini(messages, timeoutMs);
        return { content: gem.content, provider: 'gemini', model: gem.model };
      } else if (provider === 'deepseek') {
        const model = process.env.DEEPSEEK_MODEL || 'deepseek-chat';
        const content = await callOpenAiCompatible(
          'https://api.deepseek.com/chat/completions',
          process.env.DEEPSEEK_API_KEY!.trim(),
          model,
          messages,
          {},
          timeoutMs,
        );
        return { content, provider: 'deepseek', model };
      }
    } catch (err) {
      lastErr = err;
      console.warn(
        `[llm:${provider}] Provider failed, attempting next configured fallback:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('All configured LLM providers unavailable');
}

function countSpokenWords(text?: string): number {
  if (!text) return 0;
  return text.trim().split(/\s+/).filter(Boolean).length;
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

const NON_LATIN_SCRIPT_RE = /[\u0980-\u09FF\u0900-\u097F\u0600-\u06FF\u4E00-\u9FFF]+/g;

/**
 * Extracts readable ASCII/English visual terms from mixed-language text
 * (stripping Bengali/Hindi/Arabic/CJK scripts and art-direction suffixes).
 */
export function extractEnglishVisualKeywords(raw?: string): string {
  return (raw || '')
    .replace(NON_LATIN_SCRIPT_RE, ' ')
    .replace(/\b(?:Art direction|Color mood)\s*:[\s\S]*/gi, ' ')
    .replace(/[^a-zA-Z0-9\s,&'/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Returns true only when `raw` contains an actual descriptive English visual prompt
 * (at least 16 English chars and 3 real words), preventing Bengali scene text from collapsing
 * into generic diffusion fallbacks.
 */
export function hasUsableEnglishVisualPrompt(raw?: string): boolean {
  const english = extractEnglishVisualKeywords(raw);
  const words = english.split(/\s+/).filter((w) => /[a-zA-Z]{2,}/.test(w));
  return english.length >= 16 && words.length >= 3;
}

function buildSafeVisualFallbackPrompt(topic: string): string {
  const asciiSubject = extractEnglishVisualKeywords(topic);
  const subject =
    asciiSubject.length >= 4
      ? asciiSubject
      : 'modern business technology and digital productivity';
  return `Clean modern 3D isometric visual metaphor and sleek workspace objects representing ${subject}, crisp studio lighting, high contrast, strictly no text, no words, no letters, no numbers, no charts, no watermark, no random people portraits`;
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

const SOCIAL_STYLE_DIRECTIONS: Record<string, string> = {
  'Bold & Graphic':
    'high-impact graphic social composition with dramatic directional lighting, bold contrast, expressive emotion, crisp focus, and thumb-stopping visual punch',
  'Editorial Photoreal':
    'editorial DSLR photography with dramatic natural lighting, shallow 85mm depth of field, authentic textures, and strong human expression',
  '3D & Illustrated':
    'vibrant stylized 3D visual craft with bold volumetric lighting, glossy depth, vivid color contrast, and expressive composition',
  'Tech & Futuristic':
    'sleek modern futuristic visual atmosphere with clean glowing accents, holographic light depth, and dramatic rim contrast',
  'Warm Lifestyle':
    'authentic golden-hour lifestyle photography with rich emotional warmth, vivid natural colors, and shallow bokeh',
  'Minimal Studio':
    'striking minimalist studio composition with crisp architectural light, bold foreground subject, and strong visual silhouette',
};

const SOCIAL_COLOR_MOODS: Record<string, string> = {
  vibrant: 'vibrant energetic colors with rich saturation and high-contrast pop',
  golden: 'warm golden-amber and sunset coral tones with rich dramatic warmth',
  ocean: 'crisp ocean blue and deep teal color palette with luminous contrast',
  emerald: 'rich emerald green and brushed gold palette with crisp financial clarity',
  indigo: 'deep royal indigo and electric violet highlights with strong dark-to-light separation',
  monochrome: 'dramatic high-contrast monochrome lighting with razor-sharp tonal depth',
  pastel: 'bright airy pastel tones with crisp clean modern luminosity',
};

export function enhanceVisualPromptWithArtDirection(params: {
  basePrompt: string;
  visualStyle?: string;
  colorMood?: string;
  headlineMode?: 'clean' | 'ai_text';
  headlineText?: string;
  referenceImagesCount?: number;
}): string {
  const parts: string[] = [params.basePrompt.trim()];

  const styleDir =
    params.visualStyle && SOCIAL_STYLE_DIRECTIONS[params.visualStyle.trim()]
      ? SOCIAL_STYLE_DIRECTIONS[params.visualStyle.trim()]
      : 'eye-catching high-contrast visual composition with dramatic directional lighting, crisp focus, and rich saturated color';
  parts.push(`Art direction: ${styleDir}`);

  const moodKey = (params.colorMood || '').trim().toLowerCase();
  if (moodKey && SOCIAL_COLOR_MOODS[moodKey]) {
    parts.push(`Color mood: ${SOCIAL_COLOR_MOODS[moodKey]}`);
  } else {
    parts.push('Color mood: vivid high-contrast lighting optimized for mobile feed attention');
  }

  if (params.referenceImagesCount && params.referenceImagesCount > 0) {
    parts.push(
      `Use the ${params.referenceImagesCount} supplied reference image(s) as primary guidance for subject identity, facial likeness, clothing, or product details inside one unified balanced frame (never a collage or split panel).`,
    );
  }

  if (params.headlineMode === 'ai_text') {
    const asciiHeadline = (params.headlineText || '')
      .replace(/[\u0980-\u09FF\u0900-\u097F\u0600-\u06FF\u4E00-\u9FFF]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (asciiHeadline.length >= 3) {
      parts.push(
        `Include one large, bold, high-contrast English graphic headline "${asciiHeadline}" cleanly integrated in the design; avoid extra random small text.`,
      );
    } else {
      parts.push('Create a dramatic graphic hero poster composition with bold visual typography energy.');
    }
  }

  return parts.filter(Boolean).join('. ');
}

function buildVisualDirectionSystemPrompt(
  baseBrainPrompt: string,
  globalImageBrain: string,
): string {
  if (!globalImageBrain.trim()) {
    return baseBrainPrompt;
  }
  return [
    baseBrainPrompt,
    '',
    '---',
    'GLOBAL DEFAULT IMAGE & VISUAL BRAIN (HIGH-IMPACT TOPIC-FIRST DIRECTION):',
    '- Apply these defaults when generating `imagePrompt` (Image / Story) or `scenes[].visualPrompt` (Carousel / Reel / Long_Video).',
    '- STRICT PRIORITY RULE: The Client Workspace AI Brain above ALWAYS takes priority. NEVER override any client-specific colors, style, subjects, framing, or visual instructions.',
    '- STORYTELLING & EMOTION RULE: Never generate boring empty wooden desks or generic calm flat-lays unless specifically asked. Feature a strong unmistakable hero subject with expressive action, dramatic directional lighting, and high visual contrast.',
    '- NO UNSOLICITED WOMEN RULE: Do NOT depict women or girls randomly unless explicitly requested in the Post_Topic, Additional Instructions, or Client Workspace AI Brain (explicit user/client instructions always take priority). Otherwise depict relevant objects/environments, male professionals, neutral hands, or powerful symbolic visuals.',
    '- STRICTLY NO PIG OR PIGGY-BANK RULE: NEVER depict pigs, hogs, piglets, swine, or pig-shaped piggy-bank icons/illustrations. For saving money or education funds, depict clear glass coin jars, gold coins, safe boxes, books, graduation caps, or banking visuals instead.',
    '- AUDIENCE FIT RULE: Whenever the scene includes people, currency, clothing, or everyday settings, naturally adapt them to the Client Workspace AI Brain target audience (unless client rules state otherwise).',
    globalImageBrain,
  ].join('\n');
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
  colorMood?: string;
  headlineMode?: 'clean' | 'ai_text';
  referenceImagesCount?: number;
  followUpCommentCount?: number | 'auto';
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
    ? buildVisualDirectionSystemPrompt(baseBrainPrompt, globalImageBrain)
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

  const resolvedFollowUpCount =
    params.postType === 'Text' || params.postType === 'Image'
      ? resolveFollowUpCommentCount(params.followUpCommentCount, params.topic)
      : 0;
  const threadHookAngle =
    resolvedFollowUpCount > 0 ? selectThreadHookAngle(params.topic) : '';

  const schemaHintByType: Record<PostType, string> = {
    Text: '{"caption": "40-95 word punchy hook + versatile comment bridge + 3-5 hashtags", "followUpComments": ["1. Title\\nActionable point...", "2. Title\\nActionable point..."]}',
    Image:
      '{"caption": "40-95 word punchy hook + versatile comment bridge + 3-5 hashtags", "headline": "...", "imagePrompt": "...", "followUpComments": ["1. Title\\nActionable point...", "2. Title\\nActionable point..."]}',
    Carousel:
      '{"caption": "...", "headline": "...", "scenes": [{"visualPrompt": "...", "narration": "...", "durationSec": 4}]}',
    Reel: '{"caption": "...", "voiceoverScript": "...", "scenes": [{"visualPrompt": "...", "narration": "...", "durationSec": 5}]}',
    Story: '{"caption": "...", "headline": "...", "imagePrompt": "...", "voiceoverScript": "..."}',
    Long_Video:
      '{"caption": "...", "voiceoverScript": "500-750 word full 3-5 minute spoken narration...", "scenes": [{"visualPrompt": "...", "narration": "...", "durationSec": 20}]}',
  };

  const threadHookRule =
    resolvedFollowUpCount > 0
      ? [
          `THREAD COMMENT ARCHITECTURE (STRICT FOR ${params.postType.toUpperCase()}):`,
          `- MAIN CAPTION = PUNCHY HOOK ONLY (40–95 words max + 3–5 hashtags): Never reveal the steps or full solution inside "caption". Hook curiosity and lead the reader smoothly to check the comments below.`,
          `- ASSIGNED HOOK ANGLE FOR THIS POST: ${threadHookAngle}`,
          `- ANTI-REPETITION BRIDGE RULE: Never use repetitive cliché phrases like "বিস্তারিত কমেন্টে দেখুন" or "Check comments for details" verbatim — craft a natural, topic-specific curiosity bridge.`,
          `- FOLLOW-UP COMMENTS ("followUpComments"): Return an array of EXACTLY ${resolvedFollowUpCount} distinct, sequential plain-text comments (Comment #1 through Comment #${resolvedFollowUpCount}). Each comment covers ONE concrete numbered step/resource (e.g., "১. [Title]\\n[2-4 actionable lines]" or "1. [Title]\\n[2-4 actionable lines]" matching the Workspace AI Brain language).`,
        ].join('\n')
      : '';

  const longVideoRule =
    params.postType === 'Long_Video'
      ? 'LONG VIDEO LENGTH & STRUCTURE (STRICT): This is a 3-to-5 minute (180-300 second) narrated deep-dive video. Write "voiceoverScript" as 500-750 spoken words (~3,500-5,500 characters in smooth natural spoken sentences with clear punctuation; NO emojis, NO hashtags, NO markdown symbols, NO stage directions like [Pause] or (Music)). Cover: (1) Strong Hook, (2) 3-4 detailed Core Breakdown sections with concrete realistic numbers/examples, (3) Common Mistakes, and (4) Action Plan & Outro. Also generate 8 to 12 distinct "scenes" (each with vivid English "visualPrompt", matching spoken "narration", and "durationSec" between 18 and 25 so all scenes span 180-300 seconds).'
      : '';

  const visualRule =
    params.postType === 'Text'
      ? ''
      : 'Important: write "imagePrompt"/"visualPrompt" purely in vivid descriptive English illustrating one high-impact visual hero scene with expressive lighting, crisp depth of field, and vibrant color (never Bengali/non-Latin letters inside the image, and avoid any pig/piggy-bank icons or random unsolicited women). For "headline", write a punchy 4-8 word cover title in the same language as the caption (no hashtags, no emojis).';

  const textFormattingRule =
    'Formatting rule: output clean plain social text inside "caption" — NEVER use Markdown asterisks (**bold** or *bullets*), underscores (__), or ### headings. Use real paragraph breaks and clean bullets (• or ✅) or numbers (১., ২., ৩.).';

  const extraInstructions = params.instructions?.trim()
    ? `Additional User Visual/Content Instructions: ${params.instructions.trim()}`
    : '';
  const styleLine = params.visualStyle?.trim()
    ? `Preferred Visual Style: ${params.visualStyle.trim()}`
    : '';
  const moodLine =
    params.colorMood?.trim() && params.colorMood !== 'auto'
      ? `Color Mood Palette: ${SOCIAL_COLOR_MOODS[params.colorMood.trim().toLowerCase()] || params.colorMood.trim()}`
      : '';

  const userPrompt = [
    `Post_Type: ${params.postType}`,
    `Post_Topic: ${params.topic}`,
    extraInstructions,
    styleLine,
    moodLine,
    threadHookRule,
    longVideoRule,
    visualRule,
    textFormattingRule,
    '',
    'Return valid JSON only (use standard JSON line breaks, never literal \\\\n text, no extra wrapper text):',
    schemaHintByType[params.postType],
  ]
    .filter(Boolean)
    .join('\n');

  const { content, provider, model } = await runTextCompletion(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    params.postType === 'Long_Video' ? { timeoutMs: 90_000 } : undefined,
  );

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

  let resolvedVoiceoverScript =
    typeof parsed.voiceoverScript === 'string' ? parsed.voiceoverScript.trim() : '';

  if (params.postType === 'Long_Video') {
    const joinedSceneNarration = Array.isArray(parsed.scenes)
      ? parsed.scenes
          .map((s) => (typeof s?.narration === 'string' ? s.narration.trim() : ''))
          .filter(Boolean)
          .join(' ')
      : '';
    if (countSpokenWords(joinedSceneNarration) > countSpokenWords(resolvedVoiceoverScript)) {
      resolvedVoiceoverScript = joinedSceneNarration;
    }
    if (countSpokenWords(resolvedVoiceoverScript) < 340) {
      try {
        const expanded = await runTextCompletion(
          [
            { role: 'system', content: baseBrainPrompt },
            {
              role: 'user',
              content: [
                `Expand the following Long_Video draft script on "${params.topic}" into a complete, well-paced 3.5-to-4.5 minute spoken voiceover script (520 to 720 spoken words).`,
                'Keep the exact persona, language, practical examples, and safety guardrails from the system instructions above.',
                'Include: Hook, 3-4 detailed Core Breakdown sections with real-world examples, Common Mistakes, and Action Plan & Outro.',
                'CRITICAL TTS RULES: Output ONLY the plain spoken voiceover text — NO JSON, NO Markdown (*, **, #), NO emojis, NO hashtags, and NO [Pause]/(Music) stage directions.',
                '',
                `Draft to expand:\n${resolvedVoiceoverScript || cleanCaption}`,
              ].join('\n'),
            },
          ],
          { timeoutMs: 90_000 },
        );
        const expandedClean = sanitizeSocialPlainText(expanded.content)
          .replace(/[*#_`~]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (countSpokenWords(expandedClean) > countSpokenWords(resolvedVoiceoverScript)) {
          resolvedVoiceoverScript = expandedClean;
        }
      } catch (expandErr) {
        console.warn(
          '[textGen:longVideo] Script expansion fallback failed; keeping initial script:',
          expandErr instanceof Error ? expandErr.message : expandErr,
        );
      }
    }
  }

  const enhancedImagePrompt =
    typeof parsed.imagePrompt === 'string' && parsed.imagePrompt.trim()
      ? enhanceVisualPromptWithArtDirection({
          basePrompt: hasUsableEnglishVisualPrompt(parsed.imagePrompt)
            ? parsed.imagePrompt.trim()
            : buildSafeVisualFallbackPrompt(params.topic),
          visualStyle: params.visualStyle,
          colorMood: params.colorMood,
          headlineMode: params.headlineMode,
          headlineText:
            typeof parsed.headline === 'string' ? parsed.headline : params.topic,
          referenceImagesCount: params.referenceImagesCount,
        })
      : undefined;

  const enhancedScenes = Array.isArray(parsed.scenes)
    ? parsed.scenes.map((scene) => ({
        ...scene,
        visualPrompt: enhanceVisualPromptWithArtDirection({
          basePrompt:
            typeof scene.visualPrompt === 'string' &&
            hasUsableEnglishVisualPrompt(scene.visualPrompt)
              ? scene.visualPrompt.trim()
              : buildSafeVisualFallbackPrompt(params.topic),
          visualStyle: params.visualStyle,
          colorMood: params.colorMood,
        }),
      }))
    : undefined;

  const rawFollowUpList = Array.isArray(parsed.followUpComments)
    ? parsed.followUpComments
        .map((c) => (typeof c === 'string' ? sanitizeSocialPlainText(c) : ''))
        .filter(Boolean)
        .slice(0, resolvedFollowUpCount || FOLLOWUP_COMMENT_MAX)
    : [];

  return {
    ...parsed,
    ...(resolvedVoiceoverScript ? { voiceoverScript: resolvedVoiceoverScript } : {}),
    caption: cleanCaption,
    ...(rawFollowUpList.length > 0 ? { followUpComments: rawFollowUpList } : {}),
    ...(enhancedImagePrompt ? { imagePrompt: enhancedImagePrompt } : {}),
    ...(enhancedScenes ? { scenes: enhancedScenes } : {}),
    ...(typeof parsed.headline === 'string'
      ? { headline: sanitizeSocialPlainText(parsed.headline) }
      : {}),
    provider,
    model,
  };
}

/**
 * Generates `targetCount` distinct, topic-grounded English image prompts matching each spoken beat
 * for vertical (`Reel` 9:16) or widescreen (`Long_Video` 16:9) scenes.
 */
export async function generateVideoSceneVisualPrompts(params: {
  postType: 'Reel' | 'Long_Video';
  brainContent: string;
  topic: string;
  beats: string[];
  existingPrompts?: string[];
}): Promise<string[]> {
  const targetCount = Math.max(1, params.beats.length);
  const existing = (params.existingPrompts || [])
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter((p) => hasUsableEnglishVisualPrompt(p));
  if (existing.length >= targetCount) {
    return existing.slice(0, targetCount);
  }

  const baseBrain = params.brainContent.trim() || `Topic context: ${params.topic}`;
  const rawGlobalImageBrain = await getActiveGlobalImageBrain().catch(() => '');
  const globalImageBrain = selectRotatedGlobalImageBrainSlice(
    rawGlobalImageBrain,
    params.postType,
  );
  const systemPrompt = buildVisualDirectionSystemPrompt(baseBrain, globalImageBrain);

  const numberedBeats = params.beats
    .map((beat, idx) => `${idx + 1}. ${beat.slice(0, 220)}`)
    .join('\n');

  const framingLabel =
    params.postType === 'Long_Video' ? '16:9 widescreen' : '9:16 vertical mobile';

  const userPrompt = [
    `Topic: ${params.topic}`,
    `Create EXACTLY ${targetCount} distinct, non-repeating ${framingLabel} English "visualPrompts" corresponding 1-for-1 to the ${targetCount} spoken beats below.`,
    'Rules:',
    '- Each prompt MUST be pure vivid descriptive ENGLISH (never Bengali or non-Latin words) directly depicting the concrete subject, technology, tools, workspace, or action of the Topic and beat.',
    '- Feature unmistakable topic-relevant objects/environments (or relevant professionals only when natural to the beat—NEVER unrelated fashion portraits or unsolicited women).',
    '- Vary camera angles and environments across beats (wide tech/workspace shot, close-up software/device interaction, collaborative meeting, symbolic 3D visual) with dramatic lighting and crisp depth of field.',
    '- Strictly NO embedded text, words, letters, numbers, watermarks, or pig/piggy-bank visuals.',
    '',
    numberedBeats,
    '',
    'Return ONLY valid JSON:',
    '{"visualPrompts": ["English scene 1...", "English scene 2..."]}',
  ].join('\n');

  try {
    const { content } = await runTextCompletion(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      { timeoutMs: 90_000 },
    );
    const parsed = parseJsonObject<{ visualPrompts?: unknown[] }>(content);
    const rawList = Array.isArray(parsed.visualPrompts) ? parsed.visualPrompts : [];
    const cleaned = rawList
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((prompt) => hasUsableEnglishVisualPrompt(prompt))
      .map((prompt) => enhanceVisualPromptWithArtDirection({ basePrompt: prompt }));

    if (cleaned.length >= targetCount) {
      return cleaned.slice(0, targetCount);
    }

    const pool = [...cleaned, ...existing];
    if (pool.length === 0) {
      return Array.from({ length: targetCount }, () =>
        enhanceVisualPromptWithArtDirection({ basePrompt: buildSafeVisualFallbackPrompt(params.topic) }),
      );
    }
    return Array.from({ length: targetCount }, (_, i) => pool[i % pool.length]);
  } catch (err) {
    console.warn(
      '[textGen:videoSceneVisuals] Falling back to cycled visual prompts:',
      err instanceof Error ? err.message : err,
    );
    const pool =
      existing.length > 0
        ? existing
        : [enhanceVisualPromptWithArtDirection({ basePrompt: buildSafeVisualFallbackPrompt(params.topic) })];
    return Array.from({ length: targetCount }, (_, i) => pool[i % pool.length]);
  }
}

/**
 * Expands a Long_Video voiceover into a visual storyboard of `targetCount` distinct English image prompts
 * matching each spoken beat so visual pacing hits the user's configured images-per-minute target.
 */
export async function generateLongVideoVisualPrompts(params: {
  brainContent: string;
  topic: string;
  beats: string[];
  existingPrompts?: string[];
}): Promise<string[]> {
  return generateVideoSceneVisualPrompts({
    postType: 'Long_Video',
    ...params,
  });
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

export interface MotionGraphicScenePlanItem {
  badge: string;
  headline: string;
  subtext: string;
  visualPrompt?: string;
  metricValue?: string;
  narration: string;
  durationSec: number;
  sceneVisualId?: string;
  visualEffect?: ReelSceneVisualEffect;
}

export interface ReelMotionScriptDraft {
  caption: string;
  voiceoverScript: string;
  motionScenes: MotionGraphicScenePlanItem[];
}

function normalizeMotionGraphicScenes(
  rawScenes:
    | Array<{
        badge?: string;
        headline?: string;
        subtext?: string;
        visualPrompt?: string;
        metricValue?: string;
        narration?: string;
        durationSec?: number;
        sceneVisualId?: string;
        visualEffect?: string;
      }>
    | undefined,
  topic: string,
  fallbackNarration: string,
): MotionGraphicScenePlanItem[] {
  const usedVisualIds = new Set<string>();
  const valid = (rawScenes || [])
    .map((sc, idx) => {
      const headline = sanitizeSocialPlainText(
        typeof sc.headline === 'string' && sc.headline.trim() ? sc.headline : topic,
      );
      const subtext = sanitizeSocialPlainText(typeof sc.subtext === 'string' ? sc.subtext : '');
      const rawVisualPrompt = sanitizeSocialPlainText(
        typeof sc.visualPrompt === 'string' ? sc.visualPrompt : '',
      );
      const narration = sanitizeSocialPlainText(typeof sc.narration === 'string' ? sc.narration : '');
      const autoMatch = matchFinanceSceneForText(
        `${narration} ${headline} ${subtext}`,
        idx,
        usedVisualIds,
      );
      const aiVisualId =
        typeof sc.sceneVisualId === 'string' && isBuiltInFinanceSceneId(sc.sceneVisualId)
          ? sc.sceneVisualId.trim()
          : '';
      const resolvedVisualId = aiVisualId || autoMatch.sceneVisualId;
      usedVisualIds.add(resolvedVisualId);
      const aiEffect =
        typeof sc.visualEffect === 'string' &&
        VALID_SCENE_EFFECTS.has(sc.visualEffect.trim() as ReelSceneVisualEffect)
          ? (sc.visualEffect.trim() as ReelSceneVisualEffect)
          : autoMatch.visualEffect;

      return {
        badge: sanitizeSocialPlainText(typeof sc.badge === 'string' && sc.badge.trim() ? sc.badge : `STEP 0${idx + 1}`),
        headline,
        subtext,
        ...(hasUsableEnglishVisualPrompt(rawVisualPrompt)
          ? { visualPrompt: rawVisualPrompt }
          : {}),
        metricValue:
          typeof sc.metricValue === 'string' && sc.metricValue.trim()
            ? sanitizeSocialPlainText(sc.metricValue)
            : undefined,
        narration,
        durationSec:
          typeof sc.durationSec === 'number' && Number.isFinite(sc.durationSec)
            ? Math.min(20, Math.max(3, Math.round(sc.durationSec)))
            : 5,
        sceneVisualId: resolvedVisualId,
        visualEffect: aiEffect,
      };
    })
    .filter((s) => Boolean(s.headline || s.narration));

  if (valid.length === 0) {
    const cleanTopic = sanitizeSocialPlainText(topic);
    const cleanNarration = sanitizeSocialPlainText(fallbackNarration);
    const autoMatch = matchFinanceSceneForText(`${cleanNarration} ${cleanTopic}`, 0);
    return [
      {
        badge: 'KEY POINT',
        headline: cleanTopic,
        subtext: '',
        narration: cleanNarration,
        durationSec: 5,
        sceneVisualId: autoMatch.sceneVisualId,
        visualEffect: autoMatch.visualEffect,
      },
    ];
  }
  return valid.slice(0, 20);
}

/**
 * Generates a spoken voiceover script + structured Kinetic Motion Graphics scenes
 * (badge, big stat/metric, punchy headline, takeaway subtext, English visualPrompt, and auto-matched 2D visuals).
 */
export async function generateMotionGraphicsScript(params: {
  brainContent: string;
  topic: string;
  instructions?: string;
  sceneCount?: number;
}): Promise<ReelMotionScriptDraft> {
  const baseBrainPrompt = buildSystemPrompt(params.brainContent);
  const rawGlobalImageBrain = await getActiveGlobalImageBrain().catch(() => '');
  const globalImageBrain = selectRotatedGlobalImageBrainSlice(rawGlobalImageBrain, 'Reel');
  const systemPrompt = buildVisualDirectionSystemPrompt(baseBrainPrompt, globalImageBrain);
  const count =
    typeof params.sceneCount === 'number' && params.sceneCount > 0
      ? Math.min(20, Math.max(2, Math.round(params.sceneCount)))
      : 8;
  const userPrompt = [
    `Task: Design a ${count}-card rapid-paced animated Motion Graphics explainer Reel (~5 seconds per card): spoken voiceover script, clean social caption, and ordered scenes paired with animated Central Library illustrations and AI scene visual prompts.`,
    `Post_Topic: ${params.topic.trim()}`,
    `Target Scene Count: ${count}`,
    params.instructions?.trim()
      ? `Additional Direction: ${params.instructions.trim()}`
      : '',
    '- VOICEOVER RULES: Write `voiceoverScript` in natural spoken language matching Client Workspace AI Brain (no hashtags, emojis, bullet stars, or markdown).',
    '- CAPTION RULES: Write clean plain-text `caption` with 4-6 hashtags at bottom.',
    `- MOTION CARD RULES: Split \`voiceoverScript\` into ${count} crisp micro-cards (~7-12 spoken words / ~4-6s per card). CRITICAL SYNC RULE: Each card's \`narration\` MUST express ONLY that single card's step/point (NEVER merge Point N and Point N+1 like "তৃতীয়ত... চতুর্থত..." into one card), and joining all cards' \`narration\` in order must read identically to \`voiceoverScript\`. For each card provide:`,
    '  * `badge`: crisp 1-3 word kicker (e.g. "ধাপ ০১", "মূল সূত্র", "সতর্কতা")',
    '  * `metricValue`: optional short eye-catching number/stat/figure (e.g. "50%", "৳৫,০০০", "3x", or "" when not applicable)',
    '  * `headline`: punchy 3-6 word animated card title (same language as voiceover, no hashtags/emojis)',
    '  * `subtext`: crisp 4-10 word takeaway line below the headline',
    '  * `visualPrompt`: vivid 15-30 word pure ENGLISH AI image scene prompt illustrating the exact Topic & what `narration` says (concrete devices/workspace/tools/objects/action, strictly English only, NO Bengali/non-Latin words, NO baked text inside image, NO unsolicited women)',
    '  * `narration`: the exact short spoken sentence (~5s) heard while this card animates on screen',
    '  * `sceneVisualId`: pick the best matching ID (`fin-01`..`fin-80`) from the Global 2D Scene Library below matching what `narration` says',
    '  * `visualEffect`: one of `none`, `rain`, `money_rise`, `sparkle`, `alert_pulse` fitting the emotion/meaning of `narration`',
    '',
    'Global 2D Finance & General Scene Library:',
    buildFinanceScenePromptCatalog(),
    '',
    'Return ONLY valid JSON:',
    '{"caption": "...", "voiceoverScript": "...", "scenes": [{"badge": "...", "metricValue": "50%", "headline": "...", "subtext": "...", "visualPrompt": "Sleek modern entrepreneur workspace laptop glowing with AI workflow automation interface diagrams, dramatic studio lighting, 9:16 vertical composition, no text", "narration": "...", "durationSec": 5, "sceneVisualId": "fin-02", "visualEffect": "money_rise"}]}',
  ]
    .filter(Boolean)
    .join('\n');

  const { content } = await runTextCompletion([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]);

  const parsed = parseJsonObject<{
    caption?: string;
    voiceoverScript?: string;
    scenes?: Array<{
      badge?: string;
      headline?: string;
      subtext?: string;
      visualPrompt?: string;
      metricValue?: string;
      narration?: string;
      durationSec?: number;
      sceneVisualId?: string;
      visualEffect?: string;
    }>;
  }>(content);

  const caption = sanitizeSocialPlainText(parsed.caption || params.topic);
  const voiceoverScript = sanitizeSocialPlainText(
    parsed.voiceoverScript || parsed.caption || params.topic,
  )
    .replace(/#[^\s#]+/g, '')
    .replace(/\s+\n/g, '\n')
    .trim();

  const motionScenes = normalizeMotionGraphicScenes(parsed.scenes, params.topic, voiceoverScript);
  const canonicalVoice =
    motionScenes.length > 0 && motionScenes.every((s) => Boolean(s.narration?.trim()))
      ? motionScenes.map((s) => s.narration!.trim()).join(' ')
      : voiceoverScript;

  return {
    caption,
    voiceoverScript: canonicalVoice,
    motionScenes,
  };
}

/**
 * Re-syncs an edited voiceover script into ordered Motion Graphics kinetic scenes with auto-matched 2D library scenes.
 */
export async function syncMotionGraphicsFromVoice(params: {
  brainContent: string;
  topic: string;
  voiceoverScript: string;
  sceneCount?: number;
  instructions?: string;
}): Promise<MotionGraphicScenePlanItem[]> {
  const baseBrainPrompt = buildSystemPrompt(params.brainContent);
  const rawGlobalImageBrain = await getActiveGlobalImageBrain().catch(() => '');
  const globalImageBrain = selectRotatedGlobalImageBrainSlice(rawGlobalImageBrain, 'Reel');
  const systemPrompt = buildVisualDirectionSystemPrompt(baseBrainPrompt, globalImageBrain);
  const wordCount = params.voiceoverScript.trim().split(/\s+/).filter(Boolean).length;
  const autoCount = Math.min(20, Math.max(4, Math.round(wordCount / 11)));
  const count =
    typeof params.sceneCount === 'number' && params.sceneCount > 0
      ? Math.min(20, Math.max(2, Math.round(params.sceneCount)))
      : autoCount;
  const userPrompt = [
    `Post_Topic: ${params.topic.trim()}`,
    `Target Scene Count: ${count}`,
    params.instructions?.trim() ? `Additional Direction: ${params.instructions.trim()}` : '',
    `Voiceover_Script:\n${params.voiceoverScript.trim()}`,
    `Split the exact Voiceover_Script in order across ${count} crisp kinetic motion scenes (~5s spoken per scene) (\`badge\`, \`metricValue\`, \`headline\`, \`subtext\`, \`visualPrompt\`, \`narration\`, \`durationSec\`, \`sceneVisualId\`, \`visualEffect\`).`,
    '- Keep `visualPrompt` purely in vivid descriptive ENGLISH (15-30 words depicting concrete Topic objects/workspace/action matching `narration`, NO Bengali letters, NO baked text, NO unsolicited women).',
    'Match each scene `sceneVisualId` (`fin-01`..`fin-80`) & `visualEffect` (`none`|`rain`|`money_rise`|`sparkle`|`alert_pulse`) to what the spoken `narration` says:',
    buildFinanceScenePromptCatalog(),
    '',
    'Return ONLY valid JSON:',
    '{"scenes": [{"badge": "...", "metricValue": "", "headline": "...", "subtext": "...", "visualPrompt": "...", "narration": "...", "durationSec": 5, "sceneVisualId": "fin-02", "visualEffect": "money_rise"}]}',
  ]
    .filter(Boolean)
    .join('\n');

  const { content } = await runTextCompletion([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]);

  const parsed = parseJsonObject<{
    scenes?: Array<{
      badge?: string;
      headline?: string;
      subtext?: string;
      visualPrompt?: string;
      metricValue?: string;
      narration?: string;
      durationSec?: number;
      sceneVisualId?: string;
      visualEffect?: string;
    }>;
  }>(content);

  return normalizeMotionGraphicScenes(parsed.scenes, params.topic, params.voiceoverScript);
}

export interface SuggestedTopicItem {
  postType: PostType;
  topic: string;
}

/**
 * Generates topic & format suggestions strictly aligned with the user's live AI Brain.
 */
function cleanSuggestedTopicTitle(raw: string): string {
  let clean = raw.trim();
  const prefixRe =
    /^(?:english|bengali|bangla|বাংলা|ইংরেজি|reel\s*script|reels?|image|photo|carousel|long[_\s]*video|video|story|text|post|ছবি|রিলস?|ভিডিও|টেক্সট|পোস্ট)\s*[:\-–—]\s*/i;
  for (let i = 0; i < 3; i += 1) {
    if (!prefixRe.test(clean)) break;
    clean = clean.replace(prefixRe, '').trim();
  }
  return clean;
}

export async function generateTopicSuggestionsFromBrain(params: {
  brainContent: string;
  count?: number;
  preferredTypes?: PostType[];
  contentLanguage?: 'bn' | 'en' | 'both';
  excludeTopics?: string[];
  batchAngle?: string;
  requestedSlots?: PostType[];
}): Promise<SuggestedTopicItem[]> {
  const systemPrompt = buildSystemPrompt(params.brainContent);
  const count = Math.min(36, Math.max(1, Math.round(params.count || 8)));
  const allowedTypes: PostType[] =
    params.preferredTypes && params.preferredTypes.length > 0
      ? params.preferredTypes
      : ['Text', 'Image', 'Carousel', 'Reel', 'Long_Video'];

  const requestedCounts = new Map<PostType, number>();
  if (Array.isArray(params.requestedSlots) && params.requestedSlots.length > 0) {
    for (const t of params.requestedSlots) {
      requestedCounts.set(t, (requestedCounts.get(t) || 0) + 1);
    }
  }
  const slotMixDirective =
    requestedCounts.size > 0
      ? `EXACT FORMAT QUOTA FOR THIS BATCH: Generate these exact counts: ${Array.from(
          requestedCounts.entries(),
        )
          .map(([t, n]) => `${n}x ${t}`)
          .join(', ')}.`
      : allowedTypes.includes('Reel') && count >= 4
        ? 'Include at least 2 strong "Reel" topics (short vertical video explainers) and vary the remaining formats naturally.'
        : '';

  const lang = params.contentLanguage || 'both';
  const languageDirective =
    lang === 'bn'
      ? 'STRICT CONTENT LANGUAGE RULE: Write 100% of suggested topics in natural Bengali (বাংলা script). Do NOT generate English-only topics.'
      : lang === 'en'
        ? 'STRICT CONTENT LANGUAGE RULE: Write 100% of suggested topics in natural English. Do NOT write Bengali script.'
        : 'STRICT CONTENT LANGUAGE RULE (Bilingual Channel): Generate a balanced mix of standalone Bengali (বাংলা) topics (~50%) and standalone English topics (~50%). Each individual topic must stay cleanly in ONE language (either fully Bengali OR fully English — never mix Bengali and English sentences awkwardly inside the same topic).';

  const cleanExclude = (params.excludeTopics || [])
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 180);

  const excludeDirective =
    cleanExclude.length > 0
      ? [
          'STRICT NO-REPEAT EXCLUSION LIST (NEVER repeat, copy, or lightly paraphrase any of these recent/already-planned topics):',
          ...cleanExclude.map((t, i) => `- ${i + 1}. ${t}`),
        ].join('\n')
      : '';

  const userPrompt = [
    `Generate ${count} engaging, distinct social media post ideas STRICTLY LOCKED inside your brand's core niche and Workspace AI Brain above. Never drift outside your niche or produce generic off-brand topics.`,
    `Allowed postType values: ${allowedTypes.join(', ')}`,
    languageDirective,
    'Do NOT add language or format prefix labels such as "English:", "বাংলা:", "Reel Script:", "Image:", or "ছবি:" — write ONLY the clean standalone topic headline itself.',
    ...(slotMixDirective ? [slotMixDirective] : []),
    ...(params.batchAngle ? [`CREATIVE ANGLE FOCUS FOR THIS BATCH: ${params.batchAngle}`] : []),
    ...(excludeDirective ? ['', excludeDirective] : []),
    '',
    'Return ONLY a JSON object with this exact shape:',
    '{"items": [{"postType": "Reel", "topic": "..."}]}',
  ].join('\n');

  const { content } = await runTextCompletion(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    { timeoutMs: 38_000 },
  );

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
    const cleanTopic =
      typeof item.topic === 'string' ? cleanSuggestedTopicTitle(item.topic) : '';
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
