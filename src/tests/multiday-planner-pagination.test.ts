import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { ObjectId } from 'mongodb';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
import { SocialChannel } from '../modules/channels/channels.model.js';
import { InteractionLog } from '../modules/interactions/interactions.model.js';
import { PostLog, PostType } from '../modules/posts/posts.model.js';
import { WorkspaceTopicHistory } from '../modules/posts/topicHistory.model.js';
import {
  getDailyScheduleCadence,
  isTopicTooSimilar,
  normalizeTopicText,
  toTopicIndexEntry,
} from '../modules/posts/topicPlanner.service.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `plan-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];
const originalFetch = globalThis.fetch;

let server: http.Server;
let baseUrl = '';

async function apiRequest<T = Record<string, unknown>>(
  reqPath: string,
  options: {
    method?: string;
    cookie?: string;
    tenantId?: string;
    body?: unknown;
  } = {},
): Promise<{ status: number; json: T; rawText: string; setCookies: string[] }> {
  const headers: Record<string, string> = {
    Origin: getAllowedOrigins()[0] || 'http://localhost:3000',
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.tenantId) headers['X-Tenant-Id'] = options.tenantId;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await originalFetch(`${baseUrl}${reqPath}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const rawText = await res.text();
  let json = {} as T;
  try {
    json = rawText ? (JSON.parse(rawText) as T) : ({} as T);
  } catch {
    json = {} as T;
  }
  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = typeof getSetCookie === 'function' ? getSetCookie.call(res.headers) : [];
  return { status: res.status, json, rawText, setCookies };
}

async function signUpTestUser(label: string) {
  const email = `${runTag}-${label}@example.com`;
  const res = await apiRequest<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: { email, password: 'TestPassword123!', name: `${label} User` },
  });
  assert.equal(res.status, 200, `Signup failed: ${res.rawText}`);
  const id = res.json.user?.id || '';
  createdUserIds.push(id);
  const cookie = res.setCookies.map((c) => c.split(';')[0]).join('; ');
  return { id, email, cookie };
}

before(async () => {
  await connectToMongoDB();
  const app = createApp();
  server = app.listen(0);
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 5098;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  globalThis.fetch = originalFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));

  if (createdTenantIds.length > 0) {
    await WorkspaceTopicHistory.deleteMany({ tenantId: { $in: createdTenantIds } });
    await InteractionLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await PostLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await SocialChannel.deleteMany({ tenantId: { $in: createdTenantIds } });
    await WorkspaceConfig.deleteMany({ tenantId: { $in: createdTenantIds } });
    await TenantMember.deleteMany({ tenantId: { $in: createdTenantIds } });
    await Tenant.deleteMany({ _id: { $in: createdTenantIds } });
  }

  if (createdUserIds.length > 0) {
    const db = getDb();
    const userObjectIds = createdUserIds
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    await db.collection('session').deleteMany({ userId: { $in: createdUserIds } });
    await db.collection('account').deleteMany({ userId: { $in: createdUserIds } });
    await db.collection('user').deleteMany({
      $or: [{ id: { $in: createdUserIds } }, { _id: { $in: userObjectIds } }],
    });
  }

  await Promise.all([closeRedis(), closeMongoDB()]);
});

test('Topic planner unit checks: exact 6/day cadence & bilingual similarity blocker', () => {
  const day1 = getDailyScheduleCadence(0);
  const day2 = getDailyScheduleCadence(1);
  assert.equal(day1.length, 6);
  assert.equal(day2.length, 6);

  const countFormats = (arr: PostType[]) =>
    arr.reduce<Record<string, number>>((acc, t) => {
      acc[t] = (acc[t] || 0) + 1;
      return acc;
    }, {});

  assert.deepEqual(countFormats(day1), {
    Reel: 2,
    Long_Video: 1,
    Image: 2,
    Text: 1,
  });
  assert.deepEqual(countFormats(day2), {
    Reel: 2,
    Carousel: 1,
    Image: 2,
    Text: 1,
  });

  const existing = [
    toTopicIndexEntry('5 Common Mutual Fund Mistakes Beginners Make'),
    toTopicIndexEntry('টাকা সঞ্চয়ের ৫টি কার্যকরী নিয়ম জানুন'),
  ];

  // Duplicate / paraphrased topics must be blocked
  assert.equal(isTopicTooSimilar('5 Common Mutual Fund Mistakes Beginners Make!', existing), true);
  assert.equal(isTopicTooSimilar('Mutual fund mistakes common beginners make', existing), true);
  assert.equal(isTopicTooSimilar('টাকা সঞ্চয়ের ৫টি কার্যকরী নিয়ম দেখুন', existing), true);

  // Distinct topics in the same finance niche must pass
  assert.equal(isTopicTooSimilar('Emergency fund vs high-yield savings accounts explained', existing), false);
  assert.equal(isTopicTooSimilar('ফ্রিল্যান্সারদের জন্য মাসিক ট্যাক্স প্ল্যানিং চেকলিস্ট', existing), false);
});

test('30-day (180-post) zero-repeat AI schedule + DB topic history + 180-post bulk queue + server pagination', async () => {
  const user = await signUpTestUser('planner');
  const meRes = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: user.cookie });
  assert.equal(meRes.status, 200);
  const tenantId = meRes.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  const wsRes = await apiRequest<{ ok: boolean; data: { workspace: { id: string } } }>(
    '/api/v1/workspaces',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        name: 'Wealth Blueprint',
        aiBrainText: 'Personal finance, SIP investing, budgeting & smart money habits in Bangladesh.',
        aiBrainSource: 'in_app',
      },
    },
  );
  assert.equal(wsRes.status, 201);
  const workspaceId = wsRes.json.data.workspace.id;

  const chRes = await apiRequest<{ ok: boolean; data: { channel: { id: string } } }>(
    '/api/v1/channels/connect/facebook',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        externalAccountId: `fb-plan-${runTag}`,
        displayName: 'The Wealth Blueprint',
        accessToken: 'mock-fb-token',
      },
    },
  );
  assert.equal(chRes.status, 201);
  const channelId = chRes.json.data.channel.id;

  // Seed one historical published topic + one prior history entry to confirm exclusion
  const priorPublishedTopic = 'Historical Rule of 72 Compounding Secret';
  await PostLog.create({
    tenantId,
    userId: user.id,
    workspaceId,
    channelId,
    platform: 'facebook',
    fbPageId: `fb-plan-${runTag}`,
    postId: `HIST-${runTag}`,
    postType: 'Image',
    topic: priorPublishedTopic,
    scheduledTime: new Date(Date.now() - 86_400_000),
    status: 'Published',
  });

  // Mock OpenRouter completions returning unique topics per batch, plus deliberately injecting
  // a repeat of priorPublishedTopic in batch 1 to verify our code-level deduplication drops it!
  const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const prevAiProvider = process.env.AI_TEXT_PROVIDER;
  process.env.OPENROUTER_API_KEY = 'test-openrouter-planner-key';
  process.env.AI_TEXT_PROVIDER = 'openrouter';

  let batchSeq = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(baseUrl)) {
      return originalFetch(input, init);
    }
    if (url.includes('openrouter.ai/api/v1/chat/completions')) {
      batchSeq += 1;
      const types: PostType[] = ['Text', 'Reel', 'Reel', 'Image', 'Long_Video', 'Carousel', 'Image'];
      const subjects = [
        'Emergency Reserve', 'Index Funds', 'Tax Harvesting', 'Gold Bonds', 'Retirement Corpus',
        'Freelance Invoicing', 'Dividend Snowball', 'Debt Avalanche', 'Credit Score', 'Treasury Bills',
        'Shariah Sukuk', 'Health Insurance', 'Side Hustle', 'Budget Envelope', 'Inflation Hedge',
        'Rental Yield', 'Fixed Deposit', 'Penny Stocks', 'Currency Risk', 'Estate Will',
        'Startup Equity', 'Cashflow Forecast', 'Car Lease', 'Mortgage Payoff', 'College Savings',
        'Crypto Custody', 'Dividend Yield', 'Brokerage Fees', 'Net Worth', 'Passive Royalty',
        'Expense Audit', 'Sinking Fund', 'Margin Call', 'Portfolio Rebalance',
      ];
      const verbs = [
        'Avoid Pitfalls', 'Compare Returns', 'Optimize Strategy', 'Calculate BreakEven', 'Build Discipline',
        'Spot RedFlags', 'Automate Monthly', 'Reduce Leakage', 'Maximize Compounding', 'Audit Annually',
      ];
      const items = Array.from({ length: 34 }, (_, i) => {
        if (batchSeq === 1 && i === 0) {
          return { postType: 'Image', topic: priorPublishedTopic };
        }
        const subj = subjects[i % subjects.length];
        const verb = verbs[(batchSeq * 3 + i) % verbs.length];
        const uid = crypto.randomBytes(2).toString('hex');
        return {
          postType: types[i % types.length],
          topic: `${subj} Cycle${batchSeq} Slot${i + 1} ${verb} Case${uid}`,
        };
      });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ items }) } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    // 1. Generate 30-day (180-post) AI schedule
    const planRes = await apiRequest<{
      ok: boolean;
      data: {
        items: Array<{ dayNumber?: number; postType: PostType; topic: string }>;
        days: number;
        totalSlots: number;
        historyExcludedCount: number;
      };
    }>('/api/v1/posts/suggest-topics', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        days: 30,
        preferredTypes: ['Text', 'Image', 'Carousel', 'Reel', 'Long_Video'],
      },
    });

    assert.equal(planRes.status, 200, planRes.rawText);
    assert.equal(planRes.json.data.days, 30);
    assert.equal(planRes.json.data.items.length, 180);
    assert.ok(planRes.json.data.historyExcludedCount >= 1);

    // Confirm zero duplicates & historical topic was filtered out
    const normalizedSet = new Set<string>();
    for (const item of planRes.json.data.items) {
      const norm = normalizeTopicText(item.topic);
      assert.notEqual(norm, normalizeTopicText(priorPublishedTopic));
      assert.equal(normalizedSet.has(norm), false, `Duplicate topic detected: ${item.topic}`);
      normalizedSet.add(norm);
    }

    // Verify odd/even day cadence across all 30 days
    for (let d = 1; d <= 30; d += 1) {
      const dayItems = planRes.json.data.items.filter((i) => i.dayNumber === d);
      assert.equal(dayItems.length, 6, `Day ${d} must have 6 posts`);
      const reels = dayItems.filter((i) => i.postType === 'Reel').length;
      const longVids = dayItems.filter((i) => i.postType === 'Long_Video').length;
      const carousels = dayItems.filter((i) => i.postType === 'Carousel').length;
      const images = dayItems.filter((i) => i.postType === 'Image').length;
      const texts = dayItems.filter((i) => i.postType === 'Text').length;

      assert.equal(reels, 2, `Day ${d} should have 2 Reels`);
      assert.equal(images, 2, `Day ${d} should have 2 Images`);
      assert.equal(texts, 1, `Day ${d} should have 1 Text`);
      if (d % 2 === 1) {
        assert.equal(longVids, 1, `Odd Day ${d} should have 1 Long_Video`);
        assert.equal(carousels, 0, `Odd Day ${d} should have 0 Carousels`);
      } else {
        assert.equal(longVids, 0, `Even Day ${d} should have 0 Long_Video`);
        assert.equal(carousels, 1, `Even Day ${d} should have 1 Carousel`);
      }
    }

    // Confirm all 180 generated topics are saved in WorkspaceTopicHistory
    const historyCount = await WorkspaceTopicHistory.countDocuments({
      tenantId,
      workspaceId,
      source: 'ai_suggested',
    });
    assert.equal(historyCount, 180);

    // 2. Bulk schedule all 180 posts at once
    const bulkRes = await apiRequest<{ ok: boolean; data: { count: number } }>(
      '/api/v1/posts/schedule/bulk',
      {
        method: 'POST',
        cookie: user.cookie,
        tenantId,
        body: {
          workspaceId,
          channelIds: [channelId],
          items: planRes.json.data.items.map((item, idx) => ({
            postType: item.postType,
            topic: item.topic,
            scheduledTime: new Date(Date.now() + (idx + 1) * 3_600_000).toISOString(),
          })),
        },
      },
    );
    assert.equal(bulkRes.status, 201, bulkRes.rawText);
    assert.equal(bulkRes.json.data.count, 180);

    // 3. Test server-side pagination on /api/v1/logs/posts (180 queued + 1 published = 181 total)
    const page1 = await apiRequest<{
      ok: boolean;
      data: {
        logs: Array<{ _id: string; topic: string; status: string }>;
        counts: { all: number; QUEUED: number; Published: number };
        pagination: { page: number; limit: number; totalCount: number; totalPages: number };
      };
    }>(`/api/v1/logs/posts?workspaceId=${workspaceId}&status=QUEUED&sort=upcoming&page=1&limit=20`, {
      cookie: user.cookie,
      tenantId,
    });
    assert.equal(page1.status, 200);
    assert.equal(page1.json.data.logs.length, 20);
    assert.equal(page1.json.data.counts.QUEUED, 180);
    assert.equal(page1.json.data.counts.Published, 1);
    assert.equal(page1.json.data.counts.all, 181);
    assert.equal(page1.json.data.pagination.totalCount, 180);
    assert.equal(page1.json.data.pagination.totalPages, 9);

    const page9 = await apiRequest<{
      ok: boolean;
      data: {
        logs: Array<{ _id: string; topic: string }>;
        pagination: { page: number; limit: number; totalCount: number; totalPages: number };
      };
    }>(`/api/v1/logs/posts?workspaceId=${workspaceId}&status=QUEUED&sort=upcoming&page=9&limit=20`, {
      cookie: user.cookie,
      tenantId,
    });
    assert.equal(page9.status, 200);
    assert.equal(page9.json.data.logs.length, 20);
    assert.notEqual(page1.json.data.logs[0].topic, page9.json.data.logs[0].topic);

    // 4. Test server-side pagination on /api/v1/logs/interactions
    await InteractionLog.insertMany(
      Array.from({ length: 30 }, (_, idx) => ({
        tenantId,
        userId: user.id,
        workspaceId,
        channelId,
        platform: 'facebook',
        fbPageId: `fb-plan-${runTag}`,
        type: idx % 2 === 0 ? 'comment' : 'message',
        senderId: `sender-${idx}`,
        senderName: `User ${idx}`,
        userText: `Question #${idx + 1}`,
        aiReplyText: `Answer #${idx + 1}`,
        timestamp: new Date(Date.now() - idx * 60_000),
      })),
    );

    const inboxP2 = await apiRequest<{
      ok: boolean;
      data: {
        logs: Array<{ userText: string }>;
        counts: { all: number; message: number; comment: number };
        pagination: { page: number; limit: number; totalCount: number; totalPages: number };
      };
    }>(`/api/v1/logs/interactions?workspaceId=${workspaceId}&page=2&limit=25`, {
      cookie: user.cookie,
      tenantId,
    });
    assert.equal(inboxP2.status, 200);
    assert.equal(inboxP2.json.data.logs.length, 5);
    assert.equal(inboxP2.json.data.counts.all, 30);
    assert.equal(inboxP2.json.data.counts.comment, 15);
    assert.equal(inboxP2.json.data.counts.message, 15);
    assert.equal(inboxP2.json.data.pagination.totalPages, 2);

    // 5. Verify chunked dayOffset generation (Days 1-5 + Days 6-10) with prefix stripping & excludeTopics
    let chunkCall = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.startsWith(baseUrl)) {
        return originalFetch(input, init);
      }
      if (url.includes('openrouter.ai/api/v1/chat/completions')) {
        chunkCall += 1;
        // Inject format/language prefixes and partial word overlap across a narrow finance topic
        const items = Array.from({ length: 34 }, (_, idx) => ({
          postType: (['Reel', 'Reel', 'Long_Video', 'Image', 'Image', 'Text'] as PostType[])[idx % 6],
          topic:
            idx % 2 === 0
              ? `English: Reel Script: Mutual Fund Tax Tip Batch${chunkCall} Angle${idx + 1} ${crypto.randomBytes(2).toString('hex')}`
              : `বাংলা: ছবি: ব্যক্তিগত বাজেট কৌশল ধাপ${chunkCall} অংশ${idx + 1} ${crypto.randomBytes(2).toString('hex')}`,
        }));
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ items }) } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const chunk1 = await apiRequest<{
      ok: boolean;
      data: {
        items: Array<{ dayNumber?: number; postType: PostType; topic: string }>;
        days: number;
      };
    }>('/api/v1/posts/suggest-topics', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        days: 5,
        dayOffset: 0,
        preferredTypes: ['Text', 'Image', 'Carousel', 'Reel', 'Long_Video'],
      },
    });
    assert.equal(chunk1.status, 200, chunk1.rawText);
    assert.equal(chunk1.json.data.items.length, 30);
    assert.equal(chunk1.json.data.items[0].dayNumber, 1);
    assert.equal(chunk1.json.data.items[29].dayNumber, 5);
    assert.equal(chunk1.json.data.items.some((it) => it.postType === 'Long_Video'), true);
    for (const it of chunk1.json.data.items) {
      assert.equal(
        /^(?:english|bengali|bangla|বাংলা|reel\s*script|image|ছবি)\s*:/i.test(it.topic),
        false,
        `Prefix label should be stripped: ${it.topic}`,
      );
    }

    const chunk2 = await apiRequest<{
      ok: boolean;
      data: {
        items: Array<{ dayNumber?: number; postType: PostType; topic: string }>;
        days: number;
      };
    }>('/api/v1/posts/suggest-topics', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        days: 5,
        dayOffset: 5,
        preferredTypes: ['Text', 'Image', 'Carousel', 'Reel', 'Long_Video'],
        excludeTopics: chunk1.json.data.items.map((it) => it.topic),
      },
    });
    assert.equal(chunk2.status, 200, chunk2.rawText);
    assert.equal(chunk2.json.data.items.length, 30);
    assert.equal(chunk2.json.data.items[0].dayNumber, 6);
    assert.equal(chunk2.json.data.items[29].dayNumber, 10);
    // Day 6 is even (0-indexed dayIndex=5 => Carousel), confirming dayOffset shifts odd/even cadence
    const day6Formats = chunk2.json.data.items
      .filter((it) => it.dayNumber === 6)
      .map((it) => it.postType);
    assert.equal(day6Formats.includes('Carousel'), true);
    assert.equal(day6Formats.includes('Long_Video'), false);

    const chunk1Set = new Set(chunk1.json.data.items.map((it) => normalizeTopicText(it.topic)));
    for (const it of chunk2.json.data.items) {
      assert.equal(
        chunk1Set.has(normalizeTopicText(it.topic)),
        false,
        `Chunk 2 repeated a Chunk 1 excluded topic: ${it.topic}`,
      );
    }
  } finally {
    if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
    if (prevAiProvider === undefined) delete process.env.AI_TEXT_PROVIDER;
    else process.env.AI_TEXT_PROVIDER = prevAiProvider;
  }
});

test('Dashboard today/7-day metrics ignore purged media updatedAt & logs date/format dropdown filters work', async () => {
  const user = await signUpTestUser('datefilter');
  const meRes = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: user.cookie });
  assert.equal(meRes.status, 200);
  const tenantId = meRes.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  const wsRes = await apiRequest<{ ok: boolean; data: { workspace: { id: string } } }>(
    '/api/v1/workspaces',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        name: 'Filter Workspace',
        aiBrainText: 'Tech productivity tips.',
        aiBrainSource: 'in_app',
      },
    },
  );
  assert.equal(wsRes.status, 201);
  const workspaceId = wsRes.json.data.workspace.id;

  const chRes = await apiRequest<{ ok: boolean; data: { channel: { id: string } } }>(
    '/api/v1/channels/connect/facebook',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        externalAccountId: `fb-filter-${runTag}`,
        displayName: 'Filter Page',
        accessToken: 'mock-fb-token',
      },
    },
  );
  assert.equal(chRes.status, 201);
  const channelId = chRes.json.data.channel.id;

  const now = new Date();
  const todayNoon = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12, 0, 0),
  );
  const yesterdayNoon = new Date(todayNoon.getTime() - 24 * 60 * 60 * 1000);
  const tomorrowNoon = new Date(todayNoon.getTime() + 24 * 60 * 60 * 1000);

  // 1) Legacy Reel published yesterday, whose media was purged today (simulating updatedAt bumped to today)
  await PostLog.create({
    tenantId,
    userId: user.id,
    workspaceId,
    channelId,
    platform: 'facebook',
    fbPageId: `fb-filter-${runTag}`,
    postId: `PURGED-OLD-${runTag}`,
    postType: 'Reel',
    topic: 'Yesterday Purged Reel Topic',
    scheduledTime: yesterdayNoon,
    mediaPurgedAt: todayNoon,
    status: 'Published',
  });

  // 2) Actually published Text post today
  await PostLog.create({
    tenantId,
    userId: user.id,
    workspaceId,
    channelId,
    platform: 'facebook',
    fbPageId: `fb-filter-${runTag}`,
    postId: `PUB-TODAY-${runTag}`,
    postType: 'Text',
    topic: 'Today Text Published Topic',
    scheduledTime: todayNoon,
    publishedAt: todayNoon,
    status: 'Published',
  });

  // 3) Queued Image post for tomorrow
  await PostLog.create({
    tenantId,
    userId: user.id,
    workspaceId,
    channelId,
    platform: 'facebook',
    fbPageId: `fb-filter-${runTag}`,
    postId: `QUEUED-TOMORROW-${runTag}`,
    postType: 'Image',
    topic: 'Tomorrow Queued Image Topic',
    scheduledTime: tomorrowNoon,
    status: 'QUEUED',
  });

  const metricsRes = await apiRequest<{
    ok: boolean;
    data: {
      publishedByFormat: {
        today: { total: number; Reel: number; Text: number };
        yesterday: { total: number; Reel: number };
      };
      last7DaysSeries: Array<{ dateKey: string; total: number; published: number }>;
    };
  }>(`/api/v1/posts/metrics?workspaceId=${workspaceId}`, {
    cookie: user.cookie,
    tenantId,
  });
  assert.equal(metricsRes.status, 200, metricsRes.rawText);
  assert.equal(metricsRes.json.data.publishedByFormat.today.Reel, 0);
  assert.equal(metricsRes.json.data.publishedByFormat.today.Text, 1);
  assert.equal(metricsRes.json.data.publishedByFormat.yesterday.Reel, 1);
  assert.equal(metricsRes.json.data.last7DaysSeries.length, 7);
  const todayPoint = metricsRes.json.data.last7DaysSeries[6];
  const yesterdayPoint = metricsRes.json.data.last7DaysSeries[5];
  assert.equal(todayPoint.published, 1);
  assert.equal(yesterdayPoint.published, 1);

  const todayLogs = await apiRequest<{
    ok: boolean;
    data: { logs: Array<{ topic: string; postType: string }> };
  }>(`/api/v1/logs/posts?workspaceId=${workspaceId}&datePreset=today&postType=Text`, {
    cookie: user.cookie,
    tenantId,
  });
  assert.equal(todayLogs.status, 200);
  assert.equal(todayLogs.json.data.logs.length, 1);
  assert.equal(todayLogs.json.data.logs[0].topic, 'Today Text Published Topic');

  const tomorrowLogs = await apiRequest<{
    ok: boolean;
    data: { logs: Array<{ topic: string }> };
  }>(`/api/v1/logs/posts?workspaceId=${workspaceId}&datePreset=tomorrow`, {
    cookie: user.cookie,
    tenantId,
  });
  assert.equal(tomorrowLogs.status, 200);
  assert.equal(tomorrowLogs.json.data.logs.length, 1);
  assert.equal(tomorrowLogs.json.data.logs[0].topic, 'Tomorrow Queued Image Topic');

  await InteractionLog.create([
    {
      tenantId,
      userId: user.id,
      workspaceId,
      channelId,
      platform: 'facebook',
      type: 'comment',
      senderId: 's1',
      senderName: 'Today Commenter',
      userText: 'Today msg',
      aiReplyText: 'Reply today',
      timestamp: todayNoon,
    },
    {
      tenantId,
      userId: user.id,
      workspaceId,
      channelId,
      platform: 'facebook',
      type: 'message',
      senderId: 's2',
      senderName: 'Yesterday Sender',
      userText: 'Yesterday msg',
      aiReplyText: 'Reply yesterday',
      timestamp: yesterdayNoon,
    },
  ]);

  const inboxToday = await apiRequest<{
    ok: boolean;
    data: { logs: Array<{ senderName: string }>; counts: { all: number; comment: number; message: number } };
  }>(`/api/v1/logs/interactions?workspaceId=${workspaceId}&datePreset=today`, {
    cookie: user.cookie,
    tenantId,
  });
  assert.equal(inboxToday.status, 200);
  assert.equal(inboxToday.json.data.logs.length, 1);
  assert.equal(inboxToday.json.data.logs[0].senderName, 'Today Commenter');
  assert.equal(inboxToday.json.data.counts.all, 1);
});

test('Text & Image hook + 2-6 follow-up thread comments: Studio draft, sequential FB comments & partial retry', async () => {
  const { resolveFollowUpCommentCount, selectThreadHookAngle } = await import(
    '../modules/content/textGenerator.service.js'
  );
  const counts = new Set(
    [
      'Topic Alpha Blogging',
      'Topic Beta Freelancing Tips',
      'Topic Gamma Saving Money',
      'Topic Delta Passive Income Checklist',
      'Topic Epsilon AI Tools Review',
      'Topic Zeta Career Switch',
      'Topic Eta Portfolio Audit',
    ].map((t) => resolveFollowUpCommentCount('auto', t)),
  );
  assert.ok(counts.size >= 2, 'Auto mode should naturally vary follow-up comment counts between 2 and 6');
  for (const c of counts) {
    assert.ok(c >= 2 && c <= 6);
  }
  assert.equal(resolveFollowUpCommentCount(5, 'anything'), 5);
  assert.ok(selectThreadHookAngle('Blogging 2027').length > 20);

  const user = await signUpTestUser('threads');
  const meRes = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: user.cookie });
  assert.equal(meRes.status, 200);
  const tenantId = meRes.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  const wsRes = await apiRequest<{ ok: boolean; data: { workspace: { id: string } } }>(
    '/api/v1/workspaces',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        name: 'Thread Brand',
        aiBrainText: 'Practical Bengali & English digital marketing coaching.',
        aiBrainSource: 'in_app',
      },
    },
  );
  assert.equal(wsRes.status, 201);
  const workspaceId = wsRes.json.data.workspace.id;

  const chRes = await apiRequest<{ ok: boolean; data: { channel: { id: string } } }>(
    '/api/v1/channels/connect/facebook',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        externalAccountId: `fb-thread-${runTag}`,
        displayName: 'Thread Page',
        accessToken: 'mock-fb-thread-token',
      },
    },
  );
  assert.equal(chRes.status, 201);
  const channelId = chRes.json.data.channel.id;

  const prevDelay = process.env.FOLLOWUP_COMMENT_DELAY_MS;
  const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const prevAiProvider = process.env.AI_TEXT_PROVIDER;
  process.env.FOLLOWUP_COMMENT_DELAY_MS = '0';
  process.env.OPENROUTER_API_KEY = 'test-openrouter-thread-key';
  process.env.AI_TEXT_PROVIDER = 'openrouter';

  const postedComments: Array<{ url: string; message: string }> = [];
  let failSecondCommentOnce = true;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.startsWith(baseUrl)) {
      return originalFetch(input, init);
    }
    if (url.includes('openrouter.ai/api/v1/chat/completions')) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  caption: '২০২৭ সালে ব্লগিং শুরু করার আগে এই ৩টি ভুল এড়িয়ে চলুন 👇\n\n#Blogging #Bangladesh',
                  followUpComments: [
                    '১. নিশ বাছাই: ছোট ও নির্দিষ্ট নিশ দিয়ে শুরু করুন।',
                    '২. কন্টেন্ট প্ল্যান: প্রতি সপ্তাহে ৩টি সমস্যা-সমাধান আর্টিকেল লিখুন।',
                    '৩. SEO ও ট্র্যাফিক: প্রথম দিন থেকেই সার্চ ইন্টেন্ট মেনে লিখুন।',
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('graph.facebook.com') && url.endsWith('/feed')) {
      return new Response(JSON.stringify({ id: `fb-post-${runTag}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('graph.facebook.com') && url.includes('/comments')) {
      const bodyStr = init?.body ? init.body.toString() : '';
      const params = new URLSearchParams(bodyStr);
      const msg = params.get('message') || '';
      if (failSecondCommentOnce && msg.startsWith('২.')) {
        failSecondCommentOnce = false;
        return new Response(
          JSON.stringify({ error: { message: 'Temporary Meta rate limit on step 2' } }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        );
      }
      postedComments.push({ url, message: msg });
      return new Response(JSON.stringify({ id: `fb-cmt-${postedComments.length}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    // 1. Studio Text draft generation returns Hook caption + 3 followUpComments
    const genRes = await apiRequest<{
      ok: boolean;
      data: { caption: string; followUpComments: string[] };
    }>('/api/v1/studio/text/generate', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        topic: '2027 Blogging Roadmap',
        followUpCommentCount: 3,
      },
    });
    assert.equal(genRes.status, 200, genRes.rawText);
    assert.equal(genRes.json.data.followUpComments.length, 3);
    assert.ok(genRes.json.data.caption.includes('২০২৭'));

    // 2. Publish Text post immediately with 3 followUpComments (comment #2 fails once)
    const pubRes = await apiRequest<{
      ok: boolean;
      data: {
        job: {
          _id: string;
          status: string;
          fbPostId: string;
          followUpComments: Array<{ text: string; status: string; remoteCommentId?: string }>;
        };
      };
    }>('/api/v1/posts/schedule', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        channelIds: [channelId],
        postType: 'Text',
        topic: '2027 Blogging Roadmap',
        caption: genRes.json.data.caption,
        followUpComments: genRes.json.data.followUpComments,
        publishNow: true,
      },
    });
    assert.equal(pubRes.status, 201, pubRes.rawText);
    assert.equal(pubRes.json.data.job.status, 'Published');
    assert.equal(pubRes.json.data.job.fbPostId, `fb-post-${runTag}`);
    assert.equal(pubRes.json.data.job.followUpComments[0].status, 'posted');
    assert.equal(pubRes.json.data.job.followUpComments[1].status, 'failed');
    assert.equal(pubRes.json.data.job.followUpComments[2].status, 'posted');
    assert.equal(postedComments.length, 2);

    // 3. Retry remaining comments only posts the failed #2 without duplicating #1 or #3
    const retryRes = await apiRequest<{
      ok: boolean;
      data: {
        job: {
          followUpComments: Array<{ status: string; remoteCommentId?: string }>;
        };
      };
    }>(`/api/v1/posts/${pubRes.json.data.job._id}/retry-comments`, {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
    });
    assert.equal(retryRes.status, 200, retryRes.rawText);
    assert.equal(retryRes.json.data.job.followUpComments.every((c) => c.status === 'posted'), true);
    assert.equal(postedComments.length, 3);
    assert.ok(postedComments[2].message.startsWith('২.'));
  } finally {
    if (prevDelay === undefined) delete process.env.FOLLOWUP_COMMENT_DELAY_MS;
    else process.env.FOLLOWUP_COMMENT_DELAY_MS = prevDelay;
    if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
    if (prevAiProvider === undefined) delete process.env.AI_TEXT_PROVIDER;
    else process.env.AI_TEXT_PROVIDER = prevAiProvider;
  }
});
