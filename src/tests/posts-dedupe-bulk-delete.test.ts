import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
import { CreditTransaction, CreditWallet } from '../modules/billing/billing.model.js';
import { debitTenantCredits, grantPoolCredits } from '../modules/billing/credit.service.js';
import { SocialChannel } from '../modules/channels/channels.model.js';
import { IdeaBrief } from '../modules/ideas/idea.model.js';
import { PostLog } from '../modules/posts/posts.model.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `dedupe-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];
const createdWorkspaceIds: string[] = [];
const createdChannelIds: string[] = [];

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
    body: { email, name: `Dedupe ${label}`, password: 'TestPassword!12345' },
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
  if (createdTenantIds.length) {
    await PostLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await IdeaBrief.deleteMany({ tenantId: { $in: createdTenantIds } });
    await CreditTransaction.deleteMany({ tenantId: { $in: createdTenantIds } });
    await CreditWallet.deleteMany({ tenantId: { $in: createdTenantIds } });
    await SocialChannel.deleteMany({ tenantId: { $in: createdTenantIds } });
    await WorkspaceConfig.deleteMany({ tenantId: { $in: createdTenantIds } });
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

test('Bulk schedule blocks duplicate slots & idempotency keys, and bulk delete refunds unrendered queued credits', async () => {
  const user = await signUpTestUser('owner');
  const tenant = await Tenant.create({
    name: `Tenant ${runTag}`,
    slug: runTag,
    ownerUserId: user.id,
  });
  const tenantId = tenant._id.toString();
  createdTenantIds.push(tenantId);

  await TenantMember.create({
    tenantId,
    userId: user.id,
    role: 'TENANT_ADMIN',
    status: 'active',
  });

  const ws = await WorkspaceConfig.create({
    userId: user.id,
    tenantId,
    name: 'Test WS',
    aiBrainSource: 'in_app',
    aiBrainText: 'Tech tutorials in Bangla.',
  });
  const workspaceId = ws._id.toString();
  createdWorkspaceIds.push(workspaceId);

  const channel = await SocialChannel.create({
    tenantId,
    workspaceId,
    platform: 'facebook',
    externalAccountId: `fb-${runTag}`,
    displayName: 'Test Page',
    status: 'connected',
  });
  const channelId = channel._id.toString();
  createdChannelIds.push(channelId);

  const slot1 = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const slot2 = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
  const idemKey = `bulk-${runTag}`;

  // 1. Initial bulk schedule
  const firstRes = await apiRequest<{ ok: boolean; data: { count: number; jobs: Array<{ _id: string }> } }>(
    '/api/v1/posts/schedule/bulk',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        channelIds: [channelId],
        idempotencyKey: idemKey,
        items: [
          { postType: 'Text', topic: 'Unique Topic One', scheduledTime: slot1 },
          { postType: 'Image', topic: 'Unique Topic Two', scheduledTime: slot2 },
        ],
      },
    },
  );
  assert.equal(firstRes.status, 201, firstRes.rawText);
  assert.equal(firstRes.json.data.count, 2);

  // 2. Same idempotencyKey -> 409 CONFLICT
  const replayRes = await apiRequest('/api/v1/posts/schedule/bulk', {
    method: 'POST',
    cookie: user.cookie,
    tenantId,
    body: {
      workspaceId,
      channelIds: [channelId],
      idempotencyKey: idemKey,
      items: [{ postType: 'Text', topic: 'Unique Topic One', scheduledTime: slot1 }],
    },
  });
  assert.equal(replayRes.status, 409);

  // 3. Different idempotencyKey but EXACT SAME slot+topic -> Duplicate Slot Guard returns 409 CONFLICT
  const slotDupeRes = await apiRequest('/api/v1/posts/schedule/bulk', {
    method: 'POST',
    cookie: user.cookie,
    tenantId,
    body: {
      workspaceId,
      channelIds: [channelId],
      idempotencyKey: `bulk-2-${runTag}`,
      items: [
        { postType: 'Text', topic: 'Unique Topic One', scheduledTime: slot1 },
        { postType: 'Image', topic: 'Unique Topic Two', scheduledTime: slot2 },
      ],
    },
  });
  assert.equal(slotDupeRes.status, 409);

  // 4. Create a Published post (must NOT be deleted by bulk delete) + a QUEUED video job with debitKey (must refund!)
  await grantPoolCredits({
    tenantId,
    userId: user.id,
    pool: 'topup',
    type: 'topup_purchase',
    action: 'test_seed',
    amount: 5,
    idempotencyKey: `seed-${runTag}`,
    description: 'Seed 5 credits',
  });
  const vidDebitKey = `vid-debit-${runTag}`;
  await debitTenantCredits({
    tenantId,
    userId: user.id,
    amount: 2,
    action: 'studio_reel_queue',
    idempotencyKey: vidDebitKey,
    description: 'Debit 2 credits for queued reel',
  });

  const queuedVideo = await PostLog.create({
    tenantId,
    userId: user.id,
    workspaceId,
    channelId,
    platform: 'facebook',
    postId: `APP-VID-${runTag}`,
    postType: 'Reel',
    topic: 'Queued Reel To Cancel',
    scheduledTime: new Date(Date.now() + 8 * 3600 * 1000),
    status: 'QUEUED',
    studioPayload: { creditDebitKey: vidDebitKey, creditsCharged: 2 },
  });

  const publishedPost = await PostLog.create({
    tenantId,
    userId: user.id,
    workspaceId,
    channelId,
    platform: 'facebook',
    postId: `APP-PUB-${runTag}`,
    postType: 'Text',
    topic: 'Published Should Stay',
    scheduledTime: new Date(),
    status: 'Published',
  });

  const allDeleteIds = [
    ...firstRes.json.data.jobs.map((j) => j._id),
    queuedVideo._id.toString(),
    publishedPost._id.toString(),
  ];

  const bulkDelRes = await apiRequest<{
    ok: boolean;
    data: { deletedCount: number; refundedCredits: number };
  }>('/api/v1/posts/bulk-delete', {
    method: 'POST',
    cookie: user.cookie,
    tenantId,
    body: { postLogIds: allDeleteIds },
  });
  assert.equal(bulkDelRes.status, 200, bulkDelRes.rawText);
  assert.equal(bulkDelRes.json.data.deletedCount, 3, 'Should delete 3 QUEUED jobs and skip Published');
  assert.equal(bulkDelRes.json.data.refundedCredits, 2, 'Should auto-refund 2 credits from cancelled QUEUED Reel');

  const walletAfter = await CreditWallet.findOne({ tenantId });
  assert.equal(walletAfter?.topupCredits, 5, 'Credit balance must be restored to 5');
  const pubStillExists = await PostLog.findById(publishedPost._id);
  assert.ok(pubStillExists, 'Published post must remain untouched');
});
