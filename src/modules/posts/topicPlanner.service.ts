import { generateTopicSuggestionsFromBrain } from '../content/textGenerator.service.js';
import { IWorkspaceConfig } from '../workspaces/workspaces.model.js';
import { resolveWorkspaceBrainContent } from '../workspaces/workspaces.service.js';
import { PostLog, PostType } from './posts.model.js';
import { TopicHistorySource, WorkspaceTopicHistory } from './topicHistory.model.js';

export type PlannerDurationDays = 1 | 7 | 14 | 30;

export interface PlannedTopicItem {
  dayNumber?: number;
  postType: PostType;
  topic: string;
}

const STOPWORDS = new Set([
  // English stopwords & format/language labels
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'you', 'are', 'how', 'why',
  'what', 'when', 'where', 'who', 'into', 'about', 'using', 'make', 'more', 'best', 'tips',
  'guide', 'ways', 'things', 'every', 'before', 'after', 'over', 'under', 'only', 'just',
  'will', 'can', 'not', 'have', 'has', 'had', 'their', 'they', 'them', 'there', 'here',
  'english', 'bengali', 'bangla', 'reel', 'reels', 'script', 'image', 'photo', 'video',
  'carousel', 'text', 'post',
  // Bengali stopwords & format/language labels
  'এই', 'এবং', 'আর', 'ও', 'কীভাবে', 'কিভাবে', 'কেন', 'কী', 'কি', 'জন্য', 'থেকে', 'নিয়ে',
  'করবেন', 'করে', 'করুন', 'করা', 'হয়', 'হবে', 'হলো', 'না', 'নয়', 'আপনার', 'আপনি', 'আমার',
  'আমাদের', 'একটি', 'সহজ', 'সেরা', 'টিপস', 'গাইড', 'জানুন', 'দেখুন', 'সম্পর্কে', 'সাথে', 'মধ্যে',
  'বাংলা', 'ইংরেজি', 'ছবি', 'রিল', 'রিলস', 'ভিডিও', 'টেক্সট', 'পোস্ট',
]);

const CONTENT_PILLAR_ANGLES: readonly string[] = [
  'Core Principles, Beginner Mistakes to Avoid & Quick Daily Wins inside your niche.',
  'Step-by-Step Practical Frameworks, Checklists & Real-World Action Plans inside your niche.',
  'Common Myths vs Reality, Unpopular Truths & Side-by-Side Comparisons inside your niche.',
  'Audience Pain Points, Case Studies, Stories & Practical Problem-Solving inside your niche.',
  'Smart Habits, System Building, Tools & Sustainable Growth Routines inside your niche.',
  'Advanced Playbooks, Subtle Pitfalls, Deep Breakdowns & High-Impact Challenges inside your niche.',
];

export function normalizeTopicText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractMeaningfulTopicTokens(raw: string): string[] {
  const normalized = normalizeTopicText(raw);
  if (!normalized) return [];
  return normalized
    .split(' ')
    .filter((token) => token.length >= 2 && !STOPWORDS.has(token));
}

export interface TopicIndexEntry {
  raw: string;
  normalized: string;
  tokens: Set<string>;
}

export function toTopicIndexEntry(topic: string): TopicIndexEntry {
  return {
    raw: topic.trim(),
    normalized: normalizeTopicText(topic),
    tokens: new Set(extractMeaningfulTopicTokens(topic)),
  };
}

/**
 * Checks whether a candidate topic is an exact duplicate or too similar
 * (substring overlap, prefix match, or >=60% meaningful token overlap)
 * to any existing published, queued, or previously generated topic.
 */
export function isTopicTooSimilar(
  candidate: string,
  existing: TopicIndexEntry[],
  mode: 'strict' | 'relaxed' = 'strict',
): boolean {
  const cand = toTopicIndexEntry(candidate);
  if (!cand.normalized) return true;

  for (const prev of existing) {
    if (!prev.normalized) continue;
    if (cand.normalized === prev.normalized) return true;

    if (
      cand.normalized.length >= 18 &&
      prev.normalized.length >= 18 &&
      (cand.normalized.includes(prev.normalized) || prev.normalized.includes(cand.normalized))
    ) {
      return true;
    }

    if (cand.tokens.size >= 2 && prev.tokens.size >= 2) {
      let overlap = 0;
      for (const tk of cand.tokens) {
        if (prev.tokens.has(tk)) overlap += 1;
      }
      const minSize = Math.min(cand.tokens.size, prev.tokens.size);
      const unionSize = cand.tokens.size + prev.tokens.size - overlap;
      const jaccard = unionSize > 0 ? overlap / unionSize : 0;
      const containment = minSize > 0 ? overlap / minSize : 0;

      if (mode === 'relaxed') {
        if (jaccard >= 0.8) return true;
      } else if (jaccard >= 0.62 || (minSize >= 4 && containment >= 0.75)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns the strict 6-post daily format sequence for a 0-based day index:
 * - Odd human days (Day 1, 3, 5...): 2 Reel + 1 Long_Video + 2 Image + 1 Text
 * - Even human days (Day 2, 4, 6...): 2 Reel + 1 Carousel + 2 Image + 1 Text
 */
export function getDailyScheduleCadence(
  dayIndex: number,
  allowedTypes?: Set<PostType>,
): PostType[] {
  const isOddHumanDay = dayIndex % 2 === 0;
  const raw: PostType[] = isOddHumanDay
    ? ['Text', 'Reel', 'Reel', 'Image', 'Long_Video', 'Image']
    : ['Text', 'Reel', 'Reel', 'Image', 'Carousel', 'Image'];

  if (!allowedTypes || allowedTypes.size === 0) {
    return raw;
  }

  return raw.map((fmt) => {
    if (allowedTypes.has(fmt)) return fmt;
    if (fmt === 'Carousel' && allowedTypes.has('Image')) return 'Image';
    if (fmt === 'Long_Video' && allowedTypes.has('Reel')) return 'Reel';
    if (fmt === 'Text' && allowedTypes.has('Image')) return 'Image';
    return Array.from(allowedTypes)[0] || 'Image';
  });
}

export async function loadWorkspaceTopicHistory(params: {
  tenantId: string;
  workspaceId: string;
}): Promise<TopicIndexEntry[]> {
  const [recentLogs, savedHistory] = await Promise.all([
    PostLog.find({
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      status: { $in: ['Pending', 'QUEUED', 'Processing', 'Scheduled', 'Published'] },
    })
      .sort({ createdAt: -1 })
      .limit(300)
      .select('topic')
      .lean(),
    WorkspaceTopicHistory.find({
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
    })
      .sort({ createdAt: -1 })
      .limit(400)
      .select('topic')
      .lean(),
  ]);

  const seenNormalized = new Set<string>();
  const entries: TopicIndexEntry[] = [];

  for (const row of [...recentLogs, ...savedHistory]) {
    const clean = typeof row.topic === 'string' ? row.topic.trim() : '';
    if (!clean) continue;
    const entry = toTopicIndexEntry(clean);
    if (!entry.normalized || seenNormalized.has(entry.normalized)) continue;
    seenNormalized.add(entry.normalized);
    entries.push(entry);
  }

  return entries;
}

export async function recordWorkspaceTopicHistory(params: {
  tenantId: string;
  workspaceId: string;
  source: TopicHistorySource;
  items: Array<{ topic: string; postType: PostType }>;
}): Promise<void> {
  if (params.items.length === 0) return;

  const docs: Array<{
    tenantId: string;
    workspaceId: string;
    topic: string;
    normalizedTopic: string;
    postType: PostType;
    source: TopicHistorySource;
  }> = [];
  const seen = new Set<string>();

  for (const item of params.items) {
    const clean = item.topic.trim();
    const norm = normalizeTopicText(clean);
    if (!clean || !norm || seen.has(norm)) continue;
    seen.add(norm);
    docs.push({
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      topic: clean,
      normalizedTopic: norm,
      postType: item.postType,
      source: params.source,
    });
  }

  if (docs.length === 0) return;

  const existing = await WorkspaceTopicHistory.find({
    tenantId: params.tenantId,
    workspaceId: params.workspaceId,
    normalizedTopic: { $in: docs.map((d) => d.normalizedTopic) },
  })
    .select('normalizedTopic')
    .lean();

  const existingSet = new Set(existing.map((e) => e.normalizedTopic));
  const freshDocs = docs.filter((d) => !existingSet.has(d.normalizedTopic));
  if (freshDocs.length > 0) {
    await WorkspaceTopicHistory.insertMany(freshDocs, { ordered: false }).catch(() => undefined);
  }
}

export async function generateZeroRepeatTopics(params: {
  tenantId: string;
  workspace: IWorkspaceConfig;
  days?: number;
  dayOffset?: number;
  count?: number;
  preferredTypes?: PostType[];
  excludeTopics?: string[];
}): Promise<{
  items: PlannedTopicItem[];
  days: number;
  historyExcludedCount: number;
}> {
  const workspaceId = params.workspace._id.toString();
  const [brain, historyEntries] = await Promise.all([
    resolveWorkspaceBrainContent(params.workspace, { tenantId: params.tenantId }),
    loadWorkspaceTopicHistory({ tenantId: params.tenantId, workspaceId }),
  ]);

  const allowedSet =
    params.preferredTypes && params.preferredTypes.length > 0
      ? new Set<PostType>(params.preferredTypes)
      : undefined;

  const rollingEntries: TopicIndexEntry[] = [...historyEntries];
  if (Array.isArray(params.excludeTopics)) {
    for (const extra of params.excludeTopics) {
      const entry = toTopicIndexEntry(extra);
      if (entry.normalized) rollingEntries.unshift(entry);
    }
  }
  const historyExcludedCount = rollingEntries.length;

  // Legacy single-batch mode when days is omitted and count <= 14
  if (!params.days && params.count && params.count <= 14) {
    const rawItems = await generateTopicSuggestionsFromBrain({
      brainContent: brain.content,
      count: params.count,
      preferredTypes: params.preferredTypes,
      contentLanguage: params.workspace.contentLanguage || 'both',
      excludeTopics: rollingEntries.slice(0, 180).map((e) => e.raw),
    });

    const uniqueItems: PlannedTopicItem[] = [];
    for (const item of rawItems) {
      if (isTopicTooSimilar(item.topic, rollingEntries)) continue;
      rollingEntries.unshift(toTopicIndexEntry(item.topic));
      uniqueItems.push({ postType: item.postType, topic: item.topic });
    }
    const finalItems =
      uniqueItems.length > 0
        ? uniqueItems
        : rawItems.map((i) => ({ postType: i.postType, topic: i.topic }));

    await recordWorkspaceTopicHistory({
      tenantId: params.tenantId,
      workspaceId,
      source: 'ai_suggested',
      items: finalItems,
    });

    return {
      items: finalItems,
      days: 1,
      historyExcludedCount,
    };
  }

  const resolvedDays = Math.min(30, Math.max(1, Math.round(params.days || 1)));
  const startDayOffset = Math.max(0, Math.min(60, Math.round(params.dayOffset || 0)));

  // Build exact day-by-day 6-post/day target schedule starting at startDayOffset
  const targetSlots: Array<{ dayNumber: number; postType: PostType }> = [];
  for (let d = 0; d < resolvedDays; d += 1) {
    const absoluteDayIdx = startDayOffset + d;
    const dayFormats = getDailyScheduleCadence(absoluteDayIdx, allowedSet);
    for (const fmt of dayFormats) {
      targetSlots.push({ dayNumber: absoluteDayIdx + 1, postType: fmt });
    }
  }

  // Fill in rolling batches of 30 (5 days/batch)
  const BATCH_SIZE = 30;
  const filledTopics: Array<PlannedTopicItem | null> = targetSlots.map(() => null);
  const contentLanguage = params.workspace.contentLanguage || 'both';
  const distinctAllowed = Array.from(new Set(targetSlots.map((s) => s.postType)));

  for (let offset = 0; offset < targetSlots.length; offset += BATCH_SIZE) {
    const sliceIndices: number[] = [];
    for (let i = offset; i < Math.min(offset + BATCH_SIZE, targetSlots.length); i += 1) {
      sliceIndices.push(i);
    }

    const batchIdx = Math.floor((startDayOffset * 6 + offset) / BATCH_SIZE);
    const angle = CONTENT_PILLAR_ANGLES[batchIdx % CONTENT_PILLAR_ANGLES.length];

    let missingIndices = [...sliceIndices];
    for (let attempt = 0; attempt < 3 && missingIndices.length > 0; attempt += 1) {
      const requestedSlots = missingIndices.map((idx) => targetSlots[idx].postType);
      const requestCount = Math.min(
        36,
        Math.max(missingIndices.length, missingIndices.length + (attempt === 0 ? 4 : 6)),
      );
      const candidates = await generateTopicSuggestionsFromBrain({
        brainContent: brain.content,
        count: requestCount,
        preferredTypes: distinctAllowed,
        contentLanguage,
        requestedSlots,
        batchAngle:
          attempt === 0
            ? angle
            : `${angle} Avoid every previously listed topic cleanly and explore fresh sub-topics.`,
        excludeTopics: rollingEntries.slice(0, 180).map((e) => e.raw),
      });

      const simMode = attempt < 2 ? 'strict' : 'relaxed';
      const acceptedByType = new Map<PostType, string[]>();
      const acceptedAny: string[] = [];

      for (const cand of candidates) {
        if (isTopicTooSimilar(cand.topic, rollingEntries, simMode)) continue;
        rollingEntries.unshift(toTopicIndexEntry(cand.topic));
        const list = acceptedByType.get(cand.postType) || [];
        list.push(cand.topic);
        acceptedByType.set(cand.postType, list);
        acceptedAny.push(cand.topic);
      }

      const nextMissing: number[] = [];
      for (const idx of missingIndices) {
        const neededType = targetSlots[idx].postType;
        const matchedList = acceptedByType.get(neededType);
        if (matchedList && matchedList.length > 0) {
          const chosenTopic = matchedList.shift()!;
          const anyIdx = acceptedAny.indexOf(chosenTopic);
          if (anyIdx !== -1) acceptedAny.splice(anyIdx, 1);
          filledTopics[idx] = {
            dayNumber: targetSlots[idx].dayNumber,
            postType: neededType,
            topic: chosenTopic,
          };
        } else {
          nextMissing.push(idx);
        }
      }

      const stillMissing: number[] = [];
      for (const idx of nextMissing) {
        if (acceptedAny.length > 0) {
          const chosenTopic = acceptedAny.shift()!;
          filledTopics[idx] = {
            dayNumber: targetSlots[idx].dayNumber,
            postType: targetSlots[idx].postType,
            topic: chosenTopic,
          };
        } else {
          stillMissing.push(idx);
        }
      }
      missingIndices = stillMissing;
    }
  }

  const finalItems = filledTopics.filter((item): item is PlannedTopicItem => item !== null);
  await recordWorkspaceTopicHistory({
    tenantId: params.tenantId,
    workspaceId,
    source: 'ai_suggested',
    items: finalItems.map((i) => ({ postType: i.postType, topic: i.topic })),
  });

  return {
    items: finalItems,
    days: resolvedDays,
    historyExcludedCount,
  };
}
