import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
import { CreditTransaction, CreditWallet } from '../modules/billing/billing.model.js';
import { grantPoolCredits } from '../modules/billing/credit.service.js';
import { IdeaBrief, IdeaChatSession } from '../modules/ideas/idea.model.js';
import { buildIdeaInstructionsBlock } from '../modules/ideas/idea.service.js';
import { parseGoogleNewsRss } from '../modules/ideas/ideaResearch.service.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `ideas-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];
const createdWorkspaceIds: string[] = [];
const createdSessionIds: string[] = [];
const createdBriefIds: string[] = [];

let server: http.Server;
let baseUrl = '';

async function apiRequest<T = Record<string, unknown>>(
  route: string,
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
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${route}`, {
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

async function signUpTestUser(label: string): Promise<{ id: string; email: string; cookie: string }> {
  const email = `${runTag}-${label}@example.test`;
  const res = await apiRequest<{ user?: { id: string; email: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: { email, name: `Idea ${label}`, password: 'TestPassword!12345' },
  });
  assert.equal(res.status, 200, `Signup failed: ${res.rawText}`);
  assert.ok(res.json.user?.id);
  const cookie = res.setCookies
    .map((c) => c.split(';')[0])
    .filter(Boolean)
    .join('; ');
  createdUserIds.push(res.json.user.id);
  return { id: res.json.user.id, email: res.json.user.email, cookie };
}

before(async () => {
  await connectToMongoDB();
  const app = createApp();
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (createdBriefIds.length) {
    await IdeaBrief.deleteMany({ _id: { $in: createdBriefIds } });
  }
  if (createdSessionIds.length) {
    await IdeaChatSession.deleteMany({ _id: { $in: createdSessionIds } });
  }
  if (createdWorkspaceIds.length) {
    await WorkspaceConfig.deleteMany({ _id: { $in: createdWorkspaceIds } });
  }
  if (createdTenantIds.length) {
    await CreditTransaction.deleteMany({ tenantId: { $in: createdTenantIds } });
    await CreditWallet.deleteMany({ tenantId: { $in: createdTenantIds } });
    await TenantMember.deleteMany({ tenantId: { $in: createdTenantIds } });
    await Tenant.deleteMany({ _id: { $in: createdTenantIds } });
  }
  if (createdUserIds.length) {
    await getDb().collection('session').deleteMany({ userId: { $in: createdUserIds } });
    await getDb().collection('account').deleteMany({ userId: { $in: createdUserIds } });
    await getDb().collection('user').deleteMany({ id: { $in: createdUserIds } });
  }
  await closeRedis();
  await closeMongoDB();
});

test('parseGoogleNewsRss extracts decoded Bangla/English titles and sources cleanly', () => {
  const xml = `
    <rss><channel>
      <item>
        <title><![CDATA[দেশের ১৫টি ব্যাংকের অনলাইন লেনদেন সাময়িক বন্ধ &amp; আপডেট - Prothom Alo]]></title>
        <link>https://news.google.com/rss/articles/test1</link>
        <pubDate>Sun, 27 Dec 2026 12:00:00 GMT</pubDate>
        <description><![CDATA[<p>মেইনটেন্যান্সের কারণে রাত ১১টা থেকে ভোর ৫টা পর্যন্ত সেবা বন্ধ ছিল।</p>]]></description>
      </item>
    </channel></rss>
  `;
  const items = parseGoogleNewsRss(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0].source, 'Prothom Alo');
  assert.ok(items[0].title.includes('১৫টি ব্যাংকের'));
  assert.ok(items[0].title.includes('& আপডেট'));
  assert.equal(items[0].tier, 'rss');
  assert.ok((items[0].snippet || '').includes('মেইনটেন্যান্স'));
});

test('buildIdeaInstructionsBlock formats hooks, angle, and key points clearly', () => {
  const out = buildIdeaInstructionsBlock({
    hook: '১৫টি ব্যাংকে আসলে কী ঘটেছে?',
    targetAngle: 'Fact check vs rumor',
    keyPoints: ['Planned maintenance window', 'How to stay safe'],
    userNotes: 'Keep neutral tone',
  });
  assert.ok(out.includes('Opening Hook: ১৫টি ব্যাংকে'));
  assert.ok(out.includes('Core Angle: Fact check vs rumor'));
  assert.ok(out.includes('- Planned maintenance window'));
});

test('Idea Bank CRUD, 14-day TTL session sync, tenant isolation, and paid deep search preflight safety', async () => {
  const userA = await signUpTestUser('userA');
  const userB = await signUpTestUser('userB');

  const tenantA = await Tenant.create({
    name: `Tenant A ${runTag}`,
    slug: `${runTag}-a`,
    ownerUserId: userA.id,
  });
  createdTenantIds.push(tenantA._id.toString());
  await TenantMember.create({
    tenantId: tenantA._id.toString(),
    userId: userA.id,
    role: 'TENANT_ADMIN',
    status: 'active',
  });

  const tenantB = await Tenant.create({
    name: `Tenant B ${runTag}`,
    slug: `${runTag}-b`,
    ownerUserId: userB.id,
  });
  createdTenantIds.push(tenantB._id.toString());
  await TenantMember.create({
    tenantId: tenantB._id.toString(),
    userId: userB.id,
    role: 'TENANT_ADMIN',
    status: 'active',
  });

  const wsA = await WorkspaceConfig.create({
    userId: userA.id,
    tenantId: tenantA._id.toString(),
    name: 'Workspace A',
    aiBrainSource: 'in_app',
    aiBrainText: 'Bangla personal finance & cyber awareness brand.',
  });
  createdWorkspaceIds.push(wsA._id.toString());

  // 1. Seed a temporary chat session (verifying 14-day TTL expiresAt) and sync fetch via API
  const sessionA = await IdeaChatSession.create({
    tenantId: tenantA._id.toString(),
    userId: userA.id,
    workspaceId: wsA._id.toString(),
    title: 'ব্যাংকিং অনলাইন লেনদেন সচেতনতা',
    messages: [
      {
        role: 'user',
        inputType: 'voice',
        content: '১৫টি ব্যাংকের অনলাইন লেনদেন নাকি বন্ধ ছিল',
      },
    ],
    latestSummaryDraft: {
      title: 'ব্যাংকিং মেইনটেন্যান্স বনাম গুজব',
      topic: 'বাংলাদেশে ব্যাংকিং সিস্টেম মেইনটেন্যান্স ও নিরাপত্তা সচেতনতা',
      hook: '১৫টি ব্যাংকের সেবা বন্ধ — গুজব নাকি সত্যি?',
      keyPoints: ['নির্ধারিত মেইনটেন্যান্স উইন্ডো', 'গ্রাহকদের করণীয়'],
      targetAngle: 'ফ্যাক্ট-চেক ও সচেতনতা',
      recommendedFormat: 'Carousel',
      notes: 'রেফারেন্স সোর্স সংযুক্ত',
      researchSources: [],
    },
  });
  createdSessionIds.push(sessionA._id.toString());
  assert.ok(sessionA.expiresAt.getTime() > Date.now() + 13 * 24 * 60 * 60 * 1000);

  const listSessRes = await apiRequest<{ ok: boolean; data: { sessions: Array<{ _id: string }> } }>(
    `/api/v1/ideas/sessions?workspaceId=${wsA._id.toString()}`,
    { cookie: userA.cookie, tenantId: tenantA._id.toString() },
  );
  assert.equal(listSessRes.status, 200);
  assert.equal(listSessRes.json.data.sessions.length, 1);

  // 2. Finalize permanent Idea Brief from session
  const saveRes = await apiRequest<{
    ok: boolean;
    data: { brief: { _id: string; title: string; status: string; recommendedFormat: string } };
  }>('/api/v1/ideas/briefs', {
    method: 'POST',
    cookie: userA.cookie,
    tenantId: tenantA._id.toString(),
    body: {
      workspaceId: wsA._id.toString(),
      sessionId: sessionA._id.toString(),
    },
  });
  assert.equal(saveRes.status, 201, saveRes.rawText);
  const briefId = saveRes.json.data.brief._id;
  createdBriefIds.push(briefId);
  assert.equal(saveRes.json.data.brief.status, 'saved');
  assert.equal(saveRes.json.data.brief.recommendedFormat, 'Carousel');

  // 3. Manual edit on Desktop/Mobile syncs cleanly
  const patchRes = await apiRequest<{
    ok: boolean;
    data: { brief: { title: string; recommendedFormat: string; userNotes: string } };
  }>(`/api/v1/ideas/briefs/${briefId}`, {
    method: 'PATCH',
    cookie: userA.cookie,
    tenantId: tenantA._id.toString(),
    body: {
      title: 'আপডেটেড ব্যাংকিং গাইড',
      recommendedFormat: 'Reel',
      userNotes: '২ মিনিটের মধ্যে হুক শুরু হবে',
    },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.data.brief.title, 'আপডেটেড ব্যাংকিং গাইড');
  assert.equal(patchRes.json.data.brief.recommendedFormat, 'Reel');

  // 4. Cross-tenant isolation check (User B cannot access Tenant A brief)
  const crossRes = await apiRequest(`/api/v1/ideas/briefs/${briefId}`, {
    cookie: userB.cookie,
    tenantId: tenantB._id.toString(),
  });
  assert.equal(crossRes.status, 404);

  // 5. Paid Deep Search without GEMINI_API_KEY must NOT debit credits
  await grantPoolCredits({
    tenantId: tenantA._id.toString(),
    userId: userA.id,
    pool: 'topup',
    type: 'topup_purchase',
    action: 'test_seed',
    amount: 3,
    idempotencyKey: `test-seed:${runTag}`,
    description: 'Test seed credits',
  });

  const savedGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const deepNoKeyRes = await apiRequest<{ ok: boolean }>('/api/v1/ideas/chat/turn', {
      method: 'POST',
      cookie: userA.cookie,
      tenantId: tenantA._id.toString(),
      body: {
        workspaceId: wsA._id.toString(),
        sessionId: sessionA._id.toString(),
        approvePaidDeepSearch: true,
        deepSearchQuery: 'Bangladesh bank maintenance news',
      },
    });
    assert.equal(deepNoKeyRes.status, 503);
    const walletAfter = await CreditWallet.findOne({ tenantId: tenantA._id.toString() });
    assert.equal(walletAfter?.topupCredits, 3, 'Credit must remain untouched when Gemini key is absent');
  } finally {
    if (savedGeminiKey !== undefined) {
      process.env.GEMINI_API_KEY = savedGeminiKey;
    }
  }
});
