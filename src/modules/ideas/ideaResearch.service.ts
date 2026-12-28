import { cacheGetJson, cacheSetJson } from '../../config/redis.js';
import { AppError } from '../../core/errors.js';
import { safeFetchExternalUrl } from '../../core/urlSecurity.js';
import { IIdeaResearchSource } from './idea.model.js';

const RSS_CACHE_TTL_SEC = 30 * 60;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const match = block.match(re);
  return match ? decodeXmlEntities(match[1]) : '';
}

export function parseGoogleNewsRss(xml: string): IIdeaResearchSource[] {
  const items: IIdeaResearchSource[] = [];
  const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];

  for (const itemXml of itemMatches.slice(0, 8)) {
    const rawTitle = extractTag(itemXml, 'title');
    const url = extractTag(itemXml, 'link');
    const pubDate = extractTag(itemXml, 'pubDate');
    const sourceTag = extractTag(itemXml, 'source');
    const description = extractTag(itemXml, 'description');

    if (!rawTitle || !url) continue;

    let title = rawTitle;
    let source = sourceTag;
    const sepIdx = rawTitle.lastIndexOf(' - ');
    if (!source && sepIdx > 10) {
      title = rawTitle.slice(0, sepIdx).trim();
      source = rawTitle.slice(sepIdx + 3).trim();
    }

    items.push({
      title: title.slice(0, 220),
      url,
      source: (source || 'Google News').slice(0, 80),
      publishedAt: pubDate,
      snippet: description.slice(0, 280),
      tier: 'rss',
    });
  }
  return items;
}

function extractReadableTextFromHtml(html: string): string {
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');

  const paragraphs: string[] = [];
  const pMatches = cleaned.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) || [];
  for (const p of pMatches) {
    const text = decodeXmlEntities(p);
    if (text.length >= 45 && !/cookie|subscribe|advertisement|sign up/i.test(text)) {
      paragraphs.push(text);
    }
    if (paragraphs.join(' ').length >= 900) break;
  }
  return paragraphs.join(' ').slice(0, 900);
}

/**
 * Tier-1 ($0 API search cost): Searches Google News RSS feeds (Bangla BD + Global English)
 * via safeFetchExternalUrl with 30-minute Redis caching. Optionally enriches top direct URLs.
 */
export async function searchGoogleNewsRssAndArticles(
  queries: string[],
  options?: { fetchTopArticles?: number },
): Promise<{ sources: IIdeaResearchSource[]; fromCache: boolean }> {
  const cleanQueries = queries
    .map((q) => q.trim())
    .filter(Boolean)
    .slice(0, 2);

  if (cleanQueries.length === 0) {
    return { sources: [], fromCache: false };
  }

  const cacheKey = `ideas:rss:${cleanQueries.join('|').toLowerCase()}`;
  const cached = await cacheGetJson<IIdeaResearchSource[]>(cacheKey).catch(() => null);
  if (cached && cached.length > 0) {
    return { sources: cached, fromCache: true };
  }

  const feedConfigs = [
    { hl: 'bn', gl: 'BD', ceid: 'BD:bn' },
    { hl: 'en-US', gl: 'US', ceid: 'US:en' },
  ];

  const allItems: IIdeaResearchSource[] = [];
  const seenTitles = new Set<string>();

  await Promise.all(
    cleanQueries.flatMap((query) =>
      feedConfigs.map(async (cfg) => {
        try {
          const url =
            `https://news.google.com/rss/search?q=${encodeURIComponent(query)}` +
            `&hl=${cfg.hl}&gl=${cfg.gl}&ceid=${cfg.ceid}`;
          const res = await safeFetchExternalUrl(url, {
            method: 'GET',
            headers: {
              'User-Agent': 'AIFeedHQ-ResearchBot/1.0 (+https://aifeedhq.com)',
              Accept: 'application/rss+xml, application/xml, text/xml;q=0.9',
            },
            signal: AbortSignal.timeout(8_000),
          });
          if (!res.ok) return;
          const xml = await res.text();
          const parsed = parseGoogleNewsRss(xml);
          for (const item of parsed) {
            const norm = item.title.toLowerCase();
            if (seenTitles.has(norm)) continue;
            seenTitles.add(norm);
            allItems.push(item);
          }
        } catch {
          // Non-fatal: continue across remaining feeds/queries
        }
      }),
    ),
  );

  // Sort newest first when pubDate parses cleanly
  allItems.sort((a, b) => {
    const ta = a.publishedAt ? Date.parse(a.publishedAt) || 0 : 0;
    const tb = b.publishedAt ? Date.parse(b.publishedAt) || 0 : 0;
    return tb - ta;
  });

  const top = allItems.slice(0, 6);

  // Optional direct snippet enrichment on non-Google-encoded article URLs
  const articleLimit = Math.min(2, Math.max(0, options?.fetchTopArticles ?? 1));
  if (articleLimit > 0 && top.length > 0) {
    await Promise.all(
      top.slice(0, articleLimit).map(async (item) => {
        if (!item.url || item.url.includes('news.google.com/rss/articles')) return;
        try {
          const res = await safeFetchExternalUrl(item.url, {
            method: 'GET',
            headers: { 'User-Agent': 'AIFeedHQ-ResearchBot/1.0' },
            signal: AbortSignal.timeout(5_000),
          });
          if (!res.ok) return;
          const ct = res.headers.get('content-type') || '';
          if (!ct.includes('text/html')) return;
          const html = await res.text();
          const excerpt = extractReadableTextFromHtml(html);
          if (excerpt) {
            item.snippet = excerpt;
          }
        } catch {
          // Ignore blocked or slow publisher hosts cleanly
        }
      }),
    );
  }

  if (top.length > 0) {
    await cacheSetJson(cacheKey, top, RSS_CACHE_TTL_SEC).catch(() => undefined);
  }

  return { sources: top, fromCache: false };
}

function getGeminiDeepSearchModels(): string[] {
  const configured = process.env.GEMINI_SEARCH_MODEL?.trim() || process.env.GEMINI_TEXT_MODEL?.trim();
  const candidates = [configured, 'gemini-3.0-flash', 'gemini-3-flash-preview', 'gemini-2.5-flash'].filter(
    (m): m is string => Boolean(m),
  );
  return Array.from(new Set(candidates));
}

export interface GeminiDeepSearchResult {
  summaryText: string;
  sources: IIdeaResearchSource[];
  searchQueries: string[];
  model: string;
  estimatedCostUsd: number;
}

/**
 * Tier-2 (1 Credit): Strictly uses Gemini API Google Search Grounding (`tools: [{ google_search: {} }]`).
 * Never falls back to OpenRouter paid search. Throws AppError so caller refunds credit on failure.
 */
export async function runGeminiDeepSearch(params: {
  query: string;
  userMessage: string;
  conversationSummary?: string;
}): Promise<GeminiDeepSearchResult> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new AppError(
      'Deep Google Search requires GEMINI_API_KEY on the server.',
      503,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  const prompt = [
    'Conduct live Google Search verification for this content planning topic.',
    `Search focus: ${params.query}`,
    `User point/question: ${params.userMessage}`,
    params.conversationSummary ? `Prior context:\n${params.conversationSummary}` : '',
    '',
    'Instructions:',
    '1. Verify exact facts, numbers, dates, official announcements, and whether the claim is true, partially true, outdated, or rumored.',
    '2. Provide concise, bulleted verified facts with dates and named sources.',
    '3. Explicitly call out discrepancies if common social rumors exaggerate the facts.',
  ]
    .filter(Boolean)
    .join('\n');

  const models = getGeminiDeepSearchModels();
  let lastErr: Error | null = null;

  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model,
      )}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.3 },
        }),
        signal: AbortSignal.timeout(45_000),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const msg = `Gemini Grounding API error (${res.status}): ${errBody.slice(0, 240)}`;
        if (res.status === 404) {
          lastErr = new Error(msg);
          continue;
        }
        throw new AppError(msg, res.status >= 500 ? 502 : 400, 'UPSTREAM_PROVIDER_ERROR');
      }

      const data = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
          groundingMetadata?: {
            webSearchQueries?: string[];
            groundingChunks?: Array<{
              web?: { uri?: string; title?: string };
            }>;
          };
        }>;
      };

      const candidate = data.candidates?.[0];
      const text = candidate?.content?.parts
        ?.map((p) => p.text || '')
        .join('')
        .trim();
      if (!text) {
        throw new AppError(
          'Gemini Search Grounding returned an empty response.',
          502,
          'UPSTREAM_PROVIDER_ERROR',
        );
      }

      const grounding = candidate?.groundingMetadata;
      const searchQueries = Array.isArray(grounding?.webSearchQueries)
        ? grounding.webSearchQueries.filter((q): q is string => typeof q === 'string' && Boolean(q.trim()))
        : [params.query];

      const seenUrls = new Set<string>();
      const sources: IIdeaResearchSource[] = [];
      for (const chunk of grounding?.groundingChunks || []) {
        const uri = chunk.web?.uri?.trim();
        const title = chunk.web?.title?.trim() || 'Web Source';
        if (!uri || seenUrls.has(uri)) continue;
        seenUrls.add(uri);
        let sourceHost = 'Google Search';
        try {
          sourceHost = new URL(uri).hostname.replace(/^www\./, '');
        } catch {
          // keep default
        }
        sources.push({
          title: title.slice(0, 200),
          url: uri,
          source: sourceHost,
          tier: 'gemini_deep',
        });
        if (sources.length >= 8) break;
      }

      const queryCount = Math.max(1, searchQueries.length);
      // Gemini 3 grounding is $14 / 1,000 queries ($0.014/query) after 5,000/mo free allowance + ~$0.0005 tokens
      const estimatedCostUsd = Math.round((queryCount * 0.014 + 0.0005) * 1_000_000) / 1_000_000;

      return {
        summaryText: text,
        sources,
        searchQueries,
        model,
        estimatedCostUsd,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw new AppError(
    lastErr?.message || 'Gemini Deep Search failed.',
    502,
    'UPSTREAM_PROVIDER_ERROR',
  );
}
