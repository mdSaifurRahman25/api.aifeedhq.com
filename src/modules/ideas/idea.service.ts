import crypto from 'node:crypto';
import { claimDistributedKeyOnce, consumeRateLimit } from '../../config/redis.js';
import { AppError } from '../../core/errors.js';
import { recordAiCostTelemetry } from '../admin/costTelemetry.service.js';
import { Subscription } from '../billing/billing.model.js';
import {
  debitTenantCredits,
  getTenantCreditWallet,
  refundTenantCredits,
} from '../billing/credit.service.js';
import { saveUploadedStudioMedia } from '../content/content.service.js';
import {
  ChatMessage,
  runTextCompletion,
  sanitizeSocialPlainText,
} from '../content/textGenerator.service.js';
import { assertContentPolicyAllowed } from '../moderation/contentPolicy.service.js';
import { PostType } from '../posts/posts.model.js';
import { scheduleBulkInAppPosts } from '../posts/posts.service.js';
import { transcribeAudioWithGemini } from '../studio/geminiStt.service.js';
import {
  generateStudioCarouselWithCredits,
  generateStudioImageWithCredits,
  generateStudioTextDraft,
} from '../studio/studio.service.js';
import {
  planStudioVideoScript,
  queueStudioVideoJob,
  VideoVisualMode,
} from '../studio/studioVideo.service.js';
import {
  resolveTenantWorkspace,
  resolveWorkspaceBrainContent,
} from '../workspaces/workspaces.service.js';
import {
  IDEA_CHAT_TTL_MS,
  IdeaBrief,
  IdeaBriefStatus,
  IdeaChatSession,
  IdeaFormat,
  IdeaResearchTier,
  IIdeaBrief,
  IIdeaChatSession,
  IIdeaResearchSource,
  IIdeaSuggestedAngle,
  IIdeaSummaryDraft,
} from './idea.model.js';
import {
  runGeminiDeepSearch,
  searchGoogleNewsRssAndArticles,
} from './ideaResearch.service.js';

const VALID_FORMATS = new Set<IdeaFormat>(['Text', 'Image', 'Carousel', 'Reel', 'Long_Video']);
const DEEP_SEARCH_CREDIT_COST = 1;

function normalizeFormat(raw?: string): IdeaFormat {
  if (raw && VALID_FORMATS.has(raw as IdeaFormat)) {
    return raw as IdeaFormat;
  }
  return 'Reel';
}

function decodeBase64Audio(raw: string): { buffer: Buffer; mimeType?: string } {
  const trimmed = raw.trim();
  const dataUriMatch = trimmed.match(/^data:([^;]+);base64,(.+)$/i);
  if (dataUriMatch) {
    return {
      mimeType: dataUriMatch[1].trim(),
      buffer: Buffer.from(dataUriMatch[2], 'base64'),
    };
  }
  return {
    buffer: Buffer.from(trimmed, 'base64'),
  };
}

function safeParseJson<T>(raw: string): T | null {
  try {
    const cleaned = raw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    const slice = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;
    return JSON.parse(slice) as T;
  } catch {
    return null;
  }
}

async function checkFreeIdeaTurnLimit(tenantId: string): Promise<void> {
  const sub = await Subscription.findOne({ tenantId }).lean();
  const isPaid = Boolean(sub && sub.status === 'active' && sub.planCode !== 'free');
  const limit = isPaid ? 250 : 40;
  const dateKey = new Date().toISOString().slice(0, 10);
  const res = await consumeRateLimit(`ideas:free-turn:${tenantId}:${dateKey}`, limit, 24 * 60 * 60);
  if (!res.allowed) {
    throw new AppError(
      `Daily Idea Lab chat limit reached (${limit} turns/day). Please retry tomorrow or upgrade your plan.`,
      429,
      'RATE_LIMITED',
      { retryAfterSeconds: res.retryAfterSeconds },
    );
  }
}

async function classifyResearchNeed(params: {
  userMessage: string;
  historySnippet: string;
}): Promise<{
  needsRssResearch: boolean;
  rssQueries: string[];
  needsPaidWebSearchImmediately: boolean;
  deepSearchReason: string;
  deepSearchQuery: string;
}> {
  const systemPrompt = [
    'You inspect a creator brainstorming message and decide if live factual/news verification is needed BEFORE the strategist replies.',
    'Respond ONLY with strict JSON:',
    '{',
    '  "needsRssResearch": boolean,',
    '  "rssQueries": string[],',
    '  "needsPaidWebSearchImmediately": boolean,',
    '  "deepSearchReason": string,',
    '  "deepSearchQuery": string',
    '}',
    'Rules:',
    '- Set needsRssResearch=true whenever the user mentions current events, politics, banking outages, regulations, dates, statistics, company updates, viral incidents, or verifiable facts. Generate 1-2 short Google News search queries (in the user language OR concise English keywords).',
    '- Set needsPaidWebSearchImmediately=true ONLY when the user explicitly asks to verify non-news deep reference facts (technical documentation, multi-year historical stats, non-news market surveys, or explicitly commands a deep Google search).',
  ].join('\n');

  try {
    const completion = await runTextCompletion(
      [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `Recent context:\n${params.historySnippet || '(none)'}\n\nLatest user message:\n${params.userMessage}`,
        },
      ],
      { timeoutMs: 20_000 },
    );
    const parsed = safeParseJson<{
      needsRssResearch?: boolean;
      rssQueries?: string[];
      needsPaidWebSearchImmediately?: boolean;
      deepSearchReason?: string;
      deepSearchQuery?: string;
    }>(completion.content);

    if (!parsed) {
      return {
        needsRssResearch: true,
        rssQueries: [params.userMessage.slice(0, 80)],
        needsPaidWebSearchImmediately: false,
        deepSearchReason: '',
        deepSearchQuery: params.userMessage.slice(0, 120),
      };
    }

    const queries = Array.isArray(parsed.rssQueries)
      ? parsed.rssQueries.filter((q): q is string => typeof q === 'string' && Boolean(q.trim())).slice(0, 2)
      : [];

    return {
      needsRssResearch: Boolean(parsed.needsRssResearch) || queries.length > 0,
      rssQueries: queries,
      needsPaidWebSearchImmediately: Boolean(parsed.needsPaidWebSearchImmediately),
      deepSearchReason: String(parsed.deepSearchReason || '').trim(),
      deepSearchQuery: String(parsed.deepSearchQuery || queries[0] || params.userMessage).trim().slice(0, 140),
    };
  } catch {
    return {
      needsRssResearch: false,
      rssQueries: [],
      needsPaidWebSearchImmediately: false,
      deepSearchReason: '',
      deepSearchQuery: '',
    };
  }
}

interface StrategistLlmJson {
  reply: string;
  critiquePoints?: string[];
  suggestedAngles?: Array<{ title?: string; format?: string; hook?: string }>;
  deepSearchSuggested?: boolean;
  deepSearchReason?: string;
  deepSearchQuery?: string;
  summaryDraft?: {
    title?: string;
    topic?: string;
    hook?: string;
    keyPoints?: string[];
    targetAngle?: string;
    recommendedFormat?: string;
    notes?: string;
  };
}

export interface IdeaTurnResult {
  session: IIdeaChatSession;
  assistantMessage: IIdeaChatSession['messages'][number];
  transcript?: string;
  wallet: {
    subscriptionCredits: number;
    topupCredits: number;
    totalBalance: number;
  };
  creditsCharged: number;
  deepSearchCostCredits: number;
}

export async function sendIdeaChatTurn(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  sessionId?: string;
  message?: string;
  audioBase64?: string;
  mimeType?: string;
  language?: 'bn' | 'en' | 'mixed';
  approvePaidDeepSearch?: boolean;
  deepSearchQuery?: string;
}): Promise<IdeaTurnResult> {
  const workspace = await resolveTenantWorkspace(params.tenantId, params.workspaceId);
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }
  const brain = await resolveWorkspaceBrainContent(workspace, { tenantId: params.tenantId });

  let userMessage = (params.message || '').trim();
  let inputType: 'voice' | 'text' = 'text';
  let transcript: string | undefined;
  let sttCostUsd = 0;
  let sttModel = '';
  let sttProvider = '';

  if (params.audioBase64?.trim()) {
    const sub = await Subscription.findOne({ tenantId: params.tenantId }).lean();
    const isPaid = Boolean(sub && sub.status === 'active' && sub.planCode !== 'free');
    const sttLimit = isPaid ? 50 : 10;
    const dateKey = new Date().toISOString().slice(0, 10);
    const sttRl = await consumeRateLimit(
      `ideas:voice-stt:${params.tenantId}:${dateKey}`,
      sttLimit,
      86_400,
    );
    if (!sttRl.allowed) {
      throw new AppError(
        `Daily voice idea transcription limit reached (${sttLimit}/day). Type your message or retry tomorrow.`,
        429,
        'RATE_LIMITED',
        { retryAfterSeconds: sttRl.retryAfterSeconds },
      );
    }
    const decoded = decodeBase64Audio(params.audioBase64);
    if (!decoded.buffer.length || decoded.buffer.length > 18 * 1024 * 1024) {
      throw new AppError('Voice audio must be between 1 byte and 18 MB.', 400, 'VALIDATION_ERROR');
    }
    const stt = await transcribeAudioWithGemini({
      audioBuffer: decoded.buffer,
      mimeType: params.mimeType || decoded.mimeType || 'audio/m4a',
      topic: 'Social media content brainstorming',
    });
    transcript = stt.transcript.trim();
    userMessage = userMessage ? `${transcript}\n${userMessage}` : transcript;
    inputType = 'voice';
    sttCostUsd = stt.estimatedCostUsd;
    sttModel = stt.model;
    sttProvider = stt.provider;
  }

  if (!userMessage && !params.approvePaidDeepSearch) {
    throw new AppError('Provide either a text message or voice audio recording.', 400, 'VALIDATION_ERROR');
  }

  if (userMessage) {
    assertContentPolicyAllowed({ topic: userMessage.slice(0, 300), caption: userMessage });
  }

  // Load or create temporary chat session (14-day sliding TTL)
  let session: IIdeaChatSession | null = null;
  if (params.sessionId?.trim()) {
    session = await IdeaChatSession.findOne({
      _id: params.sessionId.trim(),
      tenantId: params.tenantId,
      workspaceId: workspace._id.toString(),
    });
    if (!session) {
      throw new AppError('Idea chat session not found or expired.', 404, 'NOT_FOUND');
    }
  } else {
    session = new IdeaChatSession({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: workspace._id.toString(),
      title: userMessage.slice(0, 72) || 'Voice Brainstorm',
      language: params.language || 'mixed',
      messages: [],
      latestSummaryDraft: null,
      expiresAt: new Date(Date.now() + IDEA_CHAT_TTL_MS),
    });
  }

  if (params.language) {
    session.language = params.language;
  }

  const effectiveMessage =
    userMessage ||
    params.deepSearchQuery?.trim() ||
    session.messages[session.messages.length - 1]?.content ||
    'Verify the latest facts for our discussion.';

  const historySnippet = session.messages
    .slice(-6)
    .map((m) => `${m.role === 'user' ? 'Creator' : 'Strategist'}: ${m.content}`)
    .join('\n');

  let researchTier: IdeaResearchTier = 'none';
  let researchSources: IIdeaResearchSource[] = [];
  let researchReportText = '';
  let deepSearchSuggested = false;
  let deepSearchReason = '';
  let deepSearchQuery = (params.deepSearchQuery || effectiveMessage).slice(0, 140);
  let creditsCharged = 0;
  let geminiQueryCount = 0;
  let geminiModelUsed = '';
  let geminiSearchCostUsd = 0;

  if (params.approvePaidDeepSearch) {
    if (!process.env.GEMINI_API_KEY?.trim()) {
      throw new AppError(
        'Deep Google Search requires GEMINI_API_KEY to be configured on the server. No credit was charged.',
        503,
        'UPSTREAM_PROVIDER_ERROR',
      );
    }

    const debitKey = `idea-deep-search:${params.tenantId}:${session._id.toString()}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
    await debitTenantCredits({
      tenantId: params.tenantId,
      userId: params.userId,
      amount: DEEP_SEARCH_CREDIT_COST,
      action: 'idea_deep_search',
      idempotencyKey: debitKey,
      referenceType: 'idea_session',
      referenceId: session._id.toString(),
      description: `Deep Google Search verification: ${deepSearchQuery.slice(0, 60)}`,
    });

    try {
      const deep = await runGeminiDeepSearch({
        query: deepSearchQuery,
        userMessage: effectiveMessage,
        conversationSummary: historySnippet,
      });
      researchTier = 'gemini_deep';
      researchSources = deep.sources;
      researchReportText = deep.summaryText;
      geminiQueryCount = Math.max(1, deep.searchQueries.length);
      geminiModelUsed = deep.model;
      geminiSearchCostUsd = deep.estimatedCostUsd;
      creditsCharged = DEEP_SEARCH_CREDIT_COST;
    } catch (err) {
      await refundTenantCredits({
        tenantId: params.tenantId,
        userId: params.userId,
        originalIdempotencyKey: debitKey,
        reason: 'Auto-refunded 1 credit because Deep Google Search failed.',
      }).catch(() => undefined);
      throw err;
    }
  } else {
    await checkFreeIdeaTurnLimit(params.tenantId);
    const intent = await classifyResearchNeed({
      userMessage: effectiveMessage,
      historySnippet,
    });
    deepSearchQuery = intent.deepSearchQuery || deepSearchQuery;

    if (intent.needsRssResearch && intent.rssQueries.length > 0) {
      const rss = await searchGoogleNewsRssAndArticles(intent.rssQueries, {
        fetchTopArticles: 2,
      });
      if (rss.sources.length > 0) {
        researchTier = 'rss';
        researchSources = rss.sources;
        researchReportText = rss.sources
          .map(
            (s, i) =>
              `[${i + 1}] ${s.title} (${s.source}${s.publishedAt ? `, ${s.publishedAt}` : ''})\nURL: ${s.url}\n${s.snippet ? `Excerpt: ${s.snippet}` : ''}`,
          )
          .join('\n\n');
      } else {
        deepSearchSuggested = true;
        deepSearchReason =
          intent.deepSearchReason ||
          'Free Google News RSS returned no recent matching articles. Run Deep Google Search (1 Credit) to verify across the broader web.';
      }
    }

    if (intent.needsPaidWebSearchImmediately && !deepSearchSuggested) {
      deepSearchSuggested = true;
      deepSearchReason =
        intent.deepSearchReason ||
        'This topic needs deep multi-source web verification beyond headline news (1 Credit).';
    }
  }

  // Append user message if they actually sent new text/voice (skip duplicate if triggered via popup button without new prompt)
  if (userMessage) {
    session.messages.push({
      role: 'user',
      inputType,
      content: userMessage,
      critiquePoints: [],
      suggestedAngles: [],
      researchTier: 'none',
      researchSources: [],
      deepSearchSuggested: false,
      deepSearchReason: '',
      deepSearchQuery: '',
      createdAt: new Date(),
    });
  }

  const strategistSystem = [
    'You are a sharp, objective Social Media Content Strategist & Fact-Checking Partner for the creator.',
    'NEVER act as a blind yes-man ("হ্যাঁ-মিলানো"). Challenge weak claims, verify facts against the Research Context below, flag exaggeration/rumor risks (especially for banking, finance, health, or politics), and elevate the angle so the content earns high retention and saves.',
    '',
    '=== WORKSPACE AI BRAIN (Audience, Brand Voice & Language) ===',
    brain.content.slice(0, 3000),
    '',
    researchReportText
      ? `=== LIVE VERIFIED RESEARCH CONTEXT (Tier: ${researchTier}) ===\n${researchReportText}`
      : '=== LIVE RESEARCH CONTEXT ===\nNo external sources fetched in this turn. Explicitly mention any claim that remains unverified.',
    '',
    '=== RESPONSE INSTRUCTIONS ===',
    '- Reply in the creator’s language (natural Bengali if speaking Bengali/Banglish, English if English, matching creator tone).',
    '- Output STRICT JSON with this exact shape:',
    '{',
    '  "reply": "Direct, candid strategist response (plain text, bullet points with • allowed, NO markdown ### headers or **bold**). Call out what is verified vs unverified/wrong, explain the sharpest angle, and ask 1 crisp clarifying question if needed.",',
    '  "critiquePoints": ["1-3 honest critiques, missing proofs, or compliance/reputation cautions"],',
    '  "suggestedAngles": [',
    '    { "title": "Angle title", "format": "Reel|Carousel|Text|Image|Long_Video", "hook": "Scroll-stopping opening line" }',
    '  ],',
    '  "deepSearchSuggested": boolean,',
    '  "deepSearchReason": "Short Bengali/English reason why 1-Credit Deep Web Search is needed if current free data is incomplete/outdated",',
    '  "deepSearchQuery": "Concise web search query",',
    '  "summaryDraft": {',
    '    "title": "Working content title",',
    '    "topic": "Clear refined topic statement",',
    '    "hook": "Strongest opening hook",',
    '    "keyPoints": ["Point 1", "Point 2", "Point 3"],',
    '    "targetAngle": "Agreed/recommended angle & takeaway",',
    '    "recommendedFormat": "Reel|Carousel|Text|Image|Long_Video",',
    '    "notes": "Verified caveat or CTA note"',
    '  }',
    '}',
    'Set deepSearchSuggested=true ONLY when Tier is NOT gemini_deep AND the free RSS context lacks proof/numbers/dates needed to make a confident claim.',
  ].join('\n');

  const chatMessages: ChatMessage[] = [
    { role: 'system', content: strategistSystem },
    ...session.messages.slice(-10).map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    })),
  ];

  if (params.approvePaidDeepSearch && !userMessage) {
    chatMessages.push({
      role: 'user',
      content: `Analyze the verified Deep Google Search results above for "${deepSearchQuery}" and refine our content strategy and summary draft.`,
    });
  }

  const completion = await runTextCompletion(chatMessages, { timeoutMs: 45_000 });
  const parsed = safeParseJson<StrategistLlmJson>(completion.content);

function sanitizeChatReplyPreserveBold(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/^[ \t]*#{1,6}[ \t]+(.+)$/gm, '**$1**')
    .replace(/^[ \t]*\*[ \t]+/gm, '• ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

  const rawReply = parsed?.reply?.trim() || completion.content.trim();
  const assistantReply = sanitizeChatReplyPreserveBold(rawReply);
  const critiquePoints = Array.isArray(parsed?.critiquePoints)
    ? parsed!.critiquePoints
        .map((c) => sanitizeSocialPlainText(String(c || '')))
        .filter(Boolean)
        .slice(0, 4)
    : [];
  const suggestedAngles: IIdeaSuggestedAngle[] = Array.isArray(parsed?.suggestedAngles)
    ? parsed!.suggestedAngles
        .map((a) => ({
          title: sanitizeSocialPlainText(String(a.title || '')),
          format: normalizeFormat(a.format),
          hook: sanitizeSocialPlainText(String(a.hook || '')),
        }))
        .filter((a) => a.title)
        .slice(0, 3)
    : [];

  if (researchTier !== 'gemini_deep' && parsed?.deepSearchSuggested) {
    deepSearchSuggested = true;
    deepSearchReason =
      parsed.deepSearchReason?.trim() ||
      deepSearchReason ||
      'Free news sources are incomplete for this claim — run Deep Google Search (1 Credit) to verify.';
    deepSearchQuery = parsed.deepSearchQuery?.trim() || deepSearchQuery;
  } else if (researchTier === 'gemini_deep') {
    deepSearchSuggested = false;
    deepSearchReason = '';
  }

  const existingSources = session.latestSummaryDraft?.researchSources || [];
  const mergedSourcesMap = new Map<string, IIdeaResearchSource>();
  for (const src of [...existingSources, ...researchSources]) {
    if (src.title) {
      mergedSourcesMap.set(src.url || src.title, src);
    }
  }
  const mergedSources = Array.from(mergedSourcesMap.values()).slice(0, 10);

  if (parsed?.summaryDraft) {
    const sd = parsed.summaryDraft;
    session.latestSummaryDraft = {
      title: sanitizeSocialPlainText(String(sd.title || session.title || effectiveMessage)).slice(0, 160),
      topic: sanitizeSocialPlainText(String(sd.topic || effectiveMessage)).slice(0, 300),
      hook: sanitizeSocialPlainText(String(sd.hook || '')),
      keyPoints: Array.isArray(sd.keyPoints)
        ? sd.keyPoints
            .map((k) => sanitizeSocialPlainText(String(k || '')))
            .filter(Boolean)
            .slice(0, 8)
        : [],
      targetAngle: sanitizeSocialPlainText(String(sd.targetAngle || '')),
      recommendedFormat: normalizeFormat(sd.recommendedFormat),
      notes: sanitizeSocialPlainText(String(sd.notes || '')),
      researchSources: mergedSources,
    };
    if (session.latestSummaryDraft.title) {
      session.title = session.latestSummaryDraft.title;
    }
  } else if (!session.latestSummaryDraft) {
    session.latestSummaryDraft = {
      title: effectiveMessage.slice(0, 80),
      topic: effectiveMessage.slice(0, 220),
      hook: suggestedAngles[0]?.hook || '',
      keyPoints: critiquePoints,
      targetAngle: '',
      recommendedFormat: suggestedAngles[0]?.format || 'Reel',
      notes: '',
      researchSources: mergedSources,
    };
  }

  const assistantMsg = {
    role: 'assistant' as const,
    inputType: 'text' as const,
    content: assistantReply,
    critiquePoints,
    suggestedAngles,
    researchTier,
    researchSources,
    deepSearchSuggested,
    deepSearchReason,
    deepSearchQuery,
    createdAt: new Date(),
  };

  session.messages.push(assistantMsg);
  if (session.messages.length > 40) {
    session.messages = session.messages.slice(-40);
  }
  session.expiresAt = new Date(Date.now() + IDEA_CHAT_TTL_MS);
  await session.save();

  const telemetryItems: Array<{
    component: 'image' | 'tts' | 'llm' | 'stt';
    provider: string;
    model: string;
    units: number;
    unitLabel: string;
    costUsd: number;
    isEstimated: boolean;
  }> = [
    {
      component: 'llm',
      provider: completion.provider,
      model: completion.model,
      units: 1,
      unitLabel: 'chat_turn',
      costUsd: 0.0002,
      isEstimated: true,
    },
  ];
  if (sttCostUsd > 0) {
    telemetryItems.push({
      component: 'stt',
      provider: sttProvider || 'gemini',
      model: sttModel,
      units: 1,
      unitLabel: 'voice_turn',
      costUsd: sttCostUsd,
      isEstimated: true,
    });
  }
  if (geminiQueryCount > 0) {
    telemetryItems.push({
      component: 'llm',
      provider: 'gemini-grounding',
      model: geminiModelUsed,
      units: geminiQueryCount,
      unitLabel: 'gemini_search_queries',
      costUsd: geminiSearchCostUsd,
      isEstimated: true,
    });
  }

  await recordAiCostTelemetry({
    tenantId: params.tenantId,
    userId: params.userId,
    workspaceId: workspace._id.toString(),
    postType: session.latestSummaryDraft?.recommendedFormat || 'Reel',
    action: params.approvePaidDeepSearch ? 'idea_deep_search' : 'idea_chat_turn',
    topic: session.title,
    creditsCharged,
    items: telemetryItems,
  }).catch(() => undefined);

  const walletSummary = await getTenantCreditWallet(params.tenantId);

  return {
    session,
    assistantMessage: session.messages[session.messages.length - 1],
    transcript,
    wallet: {
      subscriptionCredits: walletSummary.wallet.subscriptionCredits || 0,
      topupCredits: walletSummary.wallet.topupCredits || 0,
      totalBalance: walletSummary.totalBalance,
    },
    creditsCharged,
    deepSearchCostCredits: DEEP_SEARCH_CREDIT_COST,
  };
}

export async function listIdeaSessions(params: {
  tenantId: string;
  workspaceId?: string;
  limit?: number;
}): Promise<IIdeaChatSession[]> {
  const query: Record<string, unknown> = { tenantId: params.tenantId };
  if (params.workspaceId?.trim()) {
    query.workspaceId = params.workspaceId.trim();
  }
  return IdeaChatSession.find(query)
    .sort({ updatedAt: -1 })
    .limit(Math.min(50, Math.max(1, params.limit || 20)))
    .exec();
}

export async function getIdeaSessionById(params: {
  tenantId: string;
  sessionId: string;
}): Promise<IIdeaChatSession> {
  const session = await IdeaChatSession.findOne({
    _id: params.sessionId,
    tenantId: params.tenantId,
  });
  if (!session) {
    throw new AppError('Idea session not found or expired.', 404, 'NOT_FOUND');
  }
  return session;
}

export async function deleteIdeaSession(params: {
  tenantId: string;
  sessionId: string;
}): Promise<void> {
  await IdeaChatSession.deleteOne({ _id: params.sessionId, tenantId: params.tenantId });
}

export async function finalizeAndSaveIdeaBrief(params: {
  tenantId: string;
  userId: string;
  workspaceId: string;
  sessionId?: string;
  title?: string;
  topic?: string;
  hook?: string;
  keyPoints?: string[];
  targetAngle?: string;
  recommendedFormat?: IdeaFormat;
  userNotes?: string;
  researchSources?: IIdeaResearchSource[];
}): Promise<IIdeaBrief> {
  const workspace = await resolveTenantWorkspace(params.tenantId, params.workspaceId);
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  let session: IIdeaChatSession | null = null;
  let draft: IIdeaSummaryDraft | null = null;
  if (params.sessionId?.trim()) {
    session = await IdeaChatSession.findOne({
      _id: params.sessionId.trim(),
      tenantId: params.tenantId,
    });
    if (session) {
      draft = session.latestSummaryDraft;
    }
  }

  const title = (params.title || draft?.title || params.topic || 'Saved Idea').trim().slice(0, 180);
  const topic = (params.topic || draft?.topic || title).trim().slice(0, 400);
  if (!topic) {
    throw new AppError('Topic or summary is required to save an Idea Brief.', 400, 'VALIDATION_ERROR');
  }

  const hook = (params.hook ?? draft?.hook ?? '').trim();
  const keyPoints = Array.isArray(params.keyPoints)
    ? params.keyPoints.map((k) => String(k).trim()).filter(Boolean).slice(0, 10)
    : draft?.keyPoints || [];
  const targetAngle = (params.targetAngle ?? draft?.targetAngle ?? '').trim();
  const recommendedFormat = normalizeFormat(params.recommendedFormat || draft?.recommendedFormat);
  const userNotes = (params.userNotes ?? draft?.notes ?? '').trim();
  const researchSources = Array.isArray(params.researchSources)
    ? params.researchSources.slice(0, 10)
    : draft?.researchSources || [];

  assertContentPolicyAllowed({ topic, title, caption: `${hook}\n${keyPoints.join('\n')}` });

  // Dedupe rapid double-save from the same session + title + topic
  if (session) {
    const existingRecent = await IdeaBrief.findOne({
      tenantId: params.tenantId,
      workspaceId: workspace._id.toString(),
      sessionId: session._id.toString(),
      title,
      topic,
      createdAt: { $gte: new Date(Date.now() - 10 * 60 * 1000) },
    });
    if (existingRecent) {
      return existingRecent;
    }
  }

  const brief = await IdeaBrief.create({
    tenantId: params.tenantId,
    userId: params.userId,
    workspaceId: workspace._id.toString(),
    sessionId: session?._id.toString() || '',
    title,
    topic,
    hook,
    keyPoints,
    targetAngle,
    recommendedFormat,
    userNotes,
    researchSources,
    status: 'saved',
    linkedPostLogIds: [],
  });

  if (session) {
    session.briefId = brief._id.toString();
    await session.save();
  }

  return brief;
}

export async function listIdeaBriefs(params: {
  tenantId: string;
  workspaceId?: string;
  status?: IdeaBriefStatus;
  limit?: number;
}): Promise<IIdeaBrief[]> {
  const query: Record<string, unknown> = { tenantId: params.tenantId };
  if (params.workspaceId?.trim()) {
    query.workspaceId = params.workspaceId.trim();
  }
  if (params.status) {
    query.status = params.status;
  }
  return IdeaBrief.find(query)
    .sort({ updatedAt: -1 })
    .limit(Math.min(100, Math.max(1, params.limit || 40)))
    .exec();
}

export async function getIdeaBriefById(params: {
  tenantId: string;
  briefId: string;
}): Promise<IIdeaBrief> {
  const brief = await IdeaBrief.findOne({ _id: params.briefId, tenantId: params.tenantId });
  if (!brief) {
    throw new AppError('Saved idea brief not found.', 404, 'NOT_FOUND');
  }
  return brief;
}

export async function updateIdeaBrief(params: {
  tenantId: string;
  briefId: string;
  title?: string;
  topic?: string;
  hook?: string;
  keyPoints?: string[];
  targetAngle?: string;
  recommendedFormat?: IdeaFormat;
  userNotes?: string;
  status?: IdeaBriefStatus;
}): Promise<IIdeaBrief> {
  const brief = await getIdeaBriefById({ tenantId: params.tenantId, briefId: params.briefId });

  if (params.title !== undefined) brief.title = params.title.trim().slice(0, 180) || brief.title;
  if (params.topic !== undefined) brief.topic = params.topic.trim().slice(0, 400) || brief.topic;
  if (params.hook !== undefined) brief.hook = params.hook.trim();
  if (params.keyPoints !== undefined) {
    brief.keyPoints = params.keyPoints.map((k) => String(k).trim()).filter(Boolean).slice(0, 10);
  }
  if (params.targetAngle !== undefined) brief.targetAngle = params.targetAngle.trim();
  if (params.recommendedFormat !== undefined) {
    brief.recommendedFormat = normalizeFormat(params.recommendedFormat);
  }
  if (params.userNotes !== undefined) brief.userNotes = params.userNotes.trim();
  if (params.status !== undefined) brief.status = params.status;

  assertContentPolicyAllowed({
    topic: brief.topic,
    title: brief.title,
    caption: `${brief.hook}\n${brief.keyPoints.join('\n')}`,
  });

  await brief.save();
  return brief;
}

export async function deleteIdeaBrief(params: {
  tenantId: string;
  briefId: string;
}): Promise<void> {
  const res = await IdeaBrief.deleteOne({ _id: params.briefId, tenantId: params.tenantId });
  if (!res.deletedCount) {
    throw new AppError('Saved idea brief not found.', 404, 'NOT_FOUND');
  }
}

export function buildIdeaInstructionsBlock(brief: {
  hook?: string;
  keyPoints?: string[];
  targetAngle?: string;
  userNotes?: string;
}): string {
  const lines: string[] = [];
  if (brief.hook?.trim()) lines.push(`Opening Hook: ${brief.hook.trim()}`);
  if (brief.targetAngle?.trim()) lines.push(`Core Angle: ${brief.targetAngle.trim()}`);
  if (brief.keyPoints && brief.keyPoints.length > 0) {
    lines.push('Verified Key Points:');
    for (const kp of brief.keyPoints) {
      lines.push(`- ${kp}`);
    }
  }
  if (brief.userNotes?.trim()) lines.push(`Creator Notes: ${brief.userNotes.trim()}`);
  return lines.join('\n');
}

export async function launchIdeaBriefToQueue(params: {
  tenantId: string;
  userId: string;
  briefId: string;
  format?: IdeaFormat;
  channelIds: string[];
  publishNow?: boolean;
  scheduledTime?: Date;
  slideCount?: number;
  visualMode?: VideoVisualMode;
  idempotencyKey?: string;
}): Promise<{
  brief: IIdeaBrief;
  postType: PostType;
  queuedCount: number;
  jobIds: string[];
  creditsCharged: number;
}> {
  if (!Array.isArray(params.channelIds) || params.channelIds.length === 0) {
    throw new AppError('Select at least one connected social channel to queue.', 400, 'VALIDATION_ERROR');
  }

  if (params.idempotencyKey?.trim()) {
    const claimed = await claimDistributedKeyOnce(
      `ideas:launch:${params.tenantId}:${params.idempotencyKey.trim()}`,
      300,
    );
    if (!claimed) {
      throw new AppError('This Idea Brief launch is already queued.', 409, 'CONFLICT');
    }
  }

  const brief = await getIdeaBriefById({ tenantId: params.tenantId, briefId: params.briefId });
  const targetFormat = normalizeFormat(params.format || brief.recommendedFormat);
  const instructions = buildIdeaInstructionsBlock(brief);
  const scheduledTime = params.publishNow ? new Date() : params.scheduledTime || new Date();

  let jobIds: string[] = [];
  let creditsCharged = 0;

  if (targetFormat === 'Text') {
    const draft = await generateStudioTextDraft({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: brief.workspaceId,
      topic: brief.topic,
      instructions,
      followUpCommentCount: 'auto',
    });
    const jobs = await scheduleBulkInAppPosts({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: brief.workspaceId,
      channelIds: params.channelIds,
      items: [
        {
          postType: 'Text',
          topic: brief.topic,
          caption: draft.caption,
          followUpComments: draft.followUpComments,
          scheduledTime,
        },
      ],
    });
    jobIds = jobs.map((j) => j._id.toString());
  } else if (targetFormat === 'Image') {
    const imgRes = await generateStudioImageWithCredits({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: brief.workspaceId,
      topic: brief.topic,
      instructions,
      headlineMode: 'ai_text',
      followUpCommentCount: 'auto',
    });
    creditsCharged = imgRes.creditsCharged;
    const saved = await saveUploadedStudioMedia({
      dataUrl: imgRes.draft.imageDataUrl,
      postType: 'Image',
    });
    const jobs = await scheduleBulkInAppPosts({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: brief.workspaceId,
      channelIds: params.channelIds,
      items: [
        {
          postType: 'Image',
          topic: brief.topic,
          caption: imgRes.draft.caption,
          mediaPath: saved.mediaPath,
          mediaUrl: saved.mediaUrl,
          followUpComments: imgRes.draft.followUpComments,
          scheduledTime,
        },
      ],
    });
    jobIds = jobs.map((j) => j._id.toString());
  } else if (targetFormat === 'Carousel') {
    const slideCount = Math.min(8, Math.max(3, params.slideCount || Math.max(3, brief.keyPoints.length || 4)));
    const carRes = await generateStudioCarouselWithCredits({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: brief.workspaceId,
      topic: brief.topic,
      slideCount,
      instructions,
      headlineMode: 'ai_text',
    });
    creditsCharged = carRes.creditsCharged;
    const uploadedSlides = await Promise.all(
      carRes.slides.map((sl) =>
        saveUploadedStudioMedia({ dataUrl: sl.imageDataUrl, postType: 'Carousel' }),
      ),
    );
    const jobs = await scheduleBulkInAppPosts({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: brief.workspaceId,
      channelIds: params.channelIds,
      items: [
        {
          postType: 'Carousel',
          topic: brief.topic,
          caption: carRes.caption,
          mediaPath: uploadedSlides[0]?.mediaPath || '',
          mediaUrl: uploadedSlides[0]?.mediaUrl || '',
          mediaUrls: uploadedSlides.map((u) => u.mediaUrl),
          scheduledTime,
        },
      ],
    });
    jobIds = jobs.map((j) => j._id.toString());
  } else {
    const videoPostType: 'Reel' | 'Long_Video' =
      targetFormat === 'Long_Video' ? 'Long_Video' : 'Reel';
    const visualMode: VideoVisualMode = params.visualMode || 'hyperframes_motion';
    const plan = await planStudioVideoScript({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: brief.workspaceId,
      postType: videoPostType,
      topic: brief.topic,
      instructions,
      visualMode,
    });
    const queued = await queueStudioVideoJob({
      tenantId: params.tenantId,
      userId: params.userId,
      workspaceId: brief.workspaceId,
      channelIds: params.channelIds,
      postType: videoPostType,
      topic: brief.topic,
      caption: plan.caption,
      voiceSource: 'ai',
      voiceoverScript: plan.voiceoverScript,
      visualMode,
      templateId: 'auto',
      scenes: plan.scenes,
      publishNow: Boolean(params.publishNow),
      scheduledTime,
    });
    creditsCharged = queued.creditsCharged;
    jobIds = queued.jobs.map((j) => j._id.toString());
  }

  brief.status = 'queued';
  brief.lastLaunchedPostType = targetFormat;
  brief.linkedPostLogIds = Array.from(new Set([...(brief.linkedPostLogIds || []), ...jobIds]));
  await brief.save();

  return {
    brief,
    postType: targetFormat,
    queuedCount: jobIds.length,
    jobIds,
    creditsCharged,
  };
}
