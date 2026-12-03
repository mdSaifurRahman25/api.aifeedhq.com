import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { ObjectId } from 'mongodb';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
import {
  acquireDistributedLock,
  releaseDistributedLock,
} from '../core/locks.js';
import {
  PaymentTransaction,
  Subscription,
  UsageLedger,
} from '../modules/billing/billing.model.js';
import {
  ensureTenantBillingState,
  getCurrentPeriodKey,
} from '../modules/billing/quota.service.js';
import { SocialChannel } from '../modules/channels/channels.model.js';
import { PostLog } from '../modules/posts/posts.model.js';
import { drainDuePostJobs } from '../modules/posts/posts.service.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `slice5-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

let server: http.Server;
let baseUrl = '';
const originalFetch = globalThis.fetch;

async function apiRequest<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: string;
    cookie?: string;
    tenantId?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<{ status: number; json: T; rawText: string; setCookies: string[] }> {
  const headers: Record<string, string> = {
    Origin: getAllowedOrigins()[0] || 'http://localhost:3000',
    ...(options.headers || {}),
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.tenantId) headers['X-Tenant-Id'] = options.tenantId;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await originalFetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const rawText = await res.text();
  let json = {} as T;
  try {
    json = (rawText ? JSON.parse(rawText) : {}) as T;
  } catch {
    // non-JSON response
  }

  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [];

  return { status: res.status, json, rawText, setCookies };
}

function cookieFromSetCookies(setCookies: string[]): string {
  return setCookies
    .map((line) => line.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ');
}

async function signUpTestUser(label: string) {
  const email = `${runTag}-${label}@example.com`;
  const password = 'StrongPassword#2026!';
  const name = `Test ${label}`;

  const res = await apiRequest<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: { email, password, name },
  });
  assert.equal(
    res.status,
    200,
    `Expected sign-up 200 for ${label}, got ${res.status}: ${res.rawText}`,
  );
  const userId = res.json.user?.id;
  assert.ok(userId, 'Sign-up should return user.id');
  createdUserIds.push(userId);
  return {
    userId,
    email,
    cookie: cookieFromSetCookies(res.setCookies),
  };
}

before(async () => {
  await connectToMongoDB();
  const app = createApp();
  server = app.listen(0);
  await new Promise<void>((resolve) => {
    server.once('listening', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind test HTTP server');
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  globalThis.fetch = originalFetch;

  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  if (createdTenantIds.length > 0) {
    await SocialChannel.deleteMany({ tenantId: { $in: createdTenantIds } });
    await PostLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await WorkspaceConfig.deleteMany({ tenantId: { $in: createdTenantIds } });
    await PaymentTransaction.deleteMany({ tenantId: { $in: createdTenantIds } });
    await UsageLedger.deleteMany({ tenantId: { $in: createdTenantIds } });
    await Subscription.deleteMany({ tenantId: { $in: createdTenantIds } });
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

test('Slice 5: Distributed locks, LinkedIn & X channels, plan gating, and non-duplicating multi-worker queue', async () => {
  // 0. Distributed lock mutual exclusion
  const lockKey = `lock:test:${runTag}`;
  const acquiredA = await acquireDistributedLock(lockKey, 'worker-a', 30);
  const acquiredB = await acquireDistributedLock(lockKey, 'worker-b', 30);
  assert.equal(acquiredA, true);
  assert.equal(acquiredB, false, 'Second worker must not steal active lock');
  await releaseDistributedLock(lockKey, 'worker-b');
  const acquiredBAfterWrongRelease = await acquireDistributedLock(lockKey, 'worker-b', 30);
  assert.equal(
    acquiredBAfterWrongRelease,
    false,
    'Non-owner release must not unlock another worker lock',
  );
  await releaseDistributedLock(lockKey, 'worker-a');
  const acquiredBAfterOwnerRelease = await acquireDistributedLock(lockKey, 'worker-b', 30);
  assert.equal(acquiredBAfterOwnerRelease, true);
  await releaseDistributedLock(lockKey, 'worker-b');

  // 1. Setup user, tenant, and workspace
  const adminUser = await signUpTestUser('slice5-admin');
  const meRes = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: adminUser.cookie });
  assert.equal(meRes.status, 200);
  const tenantId = meRes.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  const wsRes = await apiRequest<{
    ok: boolean;
    data: { workspace: { id: string } };
  }>('/api/v1/workspaces', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      name: `Slice 5 WS ${runTag}`,
      googleDocBrainId: '',
      googleSheetId: '',
    },
  });
  assert.equal(wsRes.status, 201);
  const workspaceId = wsRes.json.data.workspace.id;

  // Mock upstream LinkedIn, X, and CDN media APIs
  const publishedRemoteCalls: Array<{ platform: 'linkedin' | 'x'; url: string }> = [];
  let liCounter = 0;
  let xCounter = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    // Local test server calls pass straight through
    if (url.startsWith(baseUrl)) {
      return originalFetch(input, init);
    }

    // CDN media download
    if (url.startsWith('https://cdn.example.com/')) {
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    }

    // LinkedIn endpoints
    if (url.startsWith('https://api.linkedin.com/v2/userinfo')) {
      return new Response(
        JSON.stringify({ sub: 'li-user-1', name: 'AIFeedHQ LinkedIn' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.startsWith('https://api.linkedin.com/rest/images?action=initializeUpload')) {
      return new Response(
        JSON.stringify({
          value: {
            uploadUrl: 'https://upload.linkedin.example/image-1',
            image: 'urn:li:image:img-001',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.startsWith('https://upload.linkedin.example/')) {
      return new Response(null, { status: 201, headers: { etag: '"etag-1"' } });
    }
    if (url === 'https://api.linkedin.com/rest/posts') {
      liCounter += 1;
      publishedRemoteCalls.push({ platform: 'linkedin', url });
      const postUrn = `urn:li:share:${runTag}-${liCounter}`;
      return new Response(JSON.stringify({ id: postUrn }), {
        status: 201,
        headers: {
          'Content-Type': 'application/json',
          'x-restli-id': postUrn,
        },
      });
    }

    // X (Twitter) endpoints
    if (url.startsWith('https://api.twitter.com/2/users/me')) {
      return new Response(
        JSON.stringify({ data: { id: '99887766', username: 'aifeedhq_x', name: 'AIFeedHQ X' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.startsWith('https://upload.twitter.com/1.1/media/upload.json')) {
      const bodyStr = init?.body ? String(init.body) : '';
      if (bodyStr.includes('command=INIT')) {
        return new Response(JSON.stringify({ media_id_string: 'x-media-vid-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (bodyStr.includes('command=FINALIZE')) {
        return new Response(JSON.stringify({ media_id_string: 'x-media-vid-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(null, {
        status: 204,
      });
    }
    if (url === 'https://api.twitter.com/2/tweets') {
      xCounter += 1;
      publishedRemoteCalls.push({ platform: 'x', url });
      return new Response(
        JSON.stringify({ data: { id: `tweet-${runTag}-${xCounter}` } }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }

    throw new Error(`Unexpected fetch URL in slice5 test: ${url}`);
  }) as typeof fetch;

  // 2. Plan gating: free plan blocks linkedin and x with 402
  const blockedLiRes = await apiRequest('/api/v1/channels/connect/linkedin', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      externalAccountId: 'urn:li:organization:555001',
      accessToken: 'li-token-123',
    },
  });
  assert.equal(blockedLiRes.status, 402, 'Free plan must block LinkedIn channel');

  const blockedXRes = await apiRequest('/api/v1/channels/connect/x', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      externalAccountId: '99887766',
      accessToken: 'x-token-123',
    },
  });
  assert.equal(blockedXRes.status, 402, 'Free plan must block X channel');

  // Upgrade tenant to growth plan (allows facebook, instagram, linkedin, x)
  await ensureTenantBillingState(tenantId);
  await Subscription.updateOne(
    { tenantId },
    { $set: { planCode: 'growth', status: 'active' } },
  );
  await UsageLedger.updateOne(
    { tenantId, periodKey: getCurrentPeriodKey() },
    { $set: { postLimit: 250, replyLimit: 1500 } },
  );

  // 3. Connect LinkedIn and X channels on growth plan (and verify LinkedIn Personal Profile OAuth default scopes)
  const prevLiClientId = process.env.LINKEDIN_CLIENT_ID;
  const prevLiOrgScopes = process.env.LINKEDIN_INCLUDE_ORG_SCOPES;
  try {
    process.env.LINKEDIN_CLIENT_ID = 'li-test-client-id';
    delete process.env.LINKEDIN_INCLUDE_ORG_SCOPES;

    const liOAuthDefaultRes = await apiRequest<{
      ok: boolean;
      data: { authorizeUrl: string };
    }>(`/api/v1/channels/oauth/linkedin?workspaceId=${encodeURIComponent(workspaceId)}`, {
      cookie: adminUser.cookie,
      tenantId,
    });
    assert.equal(liOAuthDefaultRes.status, 200, liOAuthDefaultRes.rawText);
    const defaultScope = new URL(liOAuthDefaultRes.json.data.authorizeUrl).searchParams.get('scope');
    assert.equal(defaultScope, 'openid profile email w_member_social');

    process.env.LINKEDIN_INCLUDE_ORG_SCOPES = 'true';
    const liOAuthOrgRes = await apiRequest<{
      ok: boolean;
      data: { authorizeUrl: string };
    }>(`/api/v1/channels/oauth/linkedin?workspaceId=${encodeURIComponent(workspaceId)}`, {
      cookie: adminUser.cookie,
      tenantId,
    });
    assert.equal(liOAuthOrgRes.status, 200, liOAuthOrgRes.rawText);
    const orgScope = new URL(liOAuthOrgRes.json.data.authorizeUrl).searchParams.get('scope');
    assert.ok(orgScope?.includes('w_organization_social'));
  } finally {
    if (prevLiClientId === undefined) delete process.env.LINKEDIN_CLIENT_ID;
    else process.env.LINKEDIN_CLIENT_ID = prevLiClientId;
    if (prevLiOrgScopes === undefined) delete process.env.LINKEDIN_INCLUDE_ORG_SCOPES;
    else process.env.LINKEDIN_INCLUDE_ORG_SCOPES = prevLiOrgScopes;
  }

  const liConnectRes = await apiRequest<{
    ok: boolean;
    data: { channel: { id: string; platform: string; displayName: string } };
  }>('/api/v1/channels/connect/linkedin', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      externalAccountId: 'urn:li:organization:555001',
      accessToken: 'li-token-123',
    },
  });
  assert.equal(liConnectRes.status, 201, liConnectRes.rawText);
  const liChannelId = liConnectRes.json.data.channel.id;

  const xConnectRes = await apiRequest<{
    ok: boolean;
    data: { channel: { id: string; platform: string; displayName: string } };
  }>('/api/v1/channels/connect/x', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      externalAccountId: '99887766',
      accessToken: 'x-token-123',
    },
  });
  assert.equal(xConnectRes.status, 201, xConnectRes.rawText);
  const xChannelId = xConnectRes.json.data.channel.id;

  // 4. Unsupported format validation before enqueueing/spending quota
  const badFormatRes = await apiRequest('/api/v1/posts/schedule', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      channelId: liChannelId,
      postType: 'Story',
      topic: 'Unsupported format check',
      caption: 'Should be rejected cleanly',
    },
  });
  assert.equal(badFormatRes.status, 400);

  // 5. Enqueue 4 due jobs (LinkedIn Text, LinkedIn Image, X Text, X Long_Video) + 1 future job
  const pastIso = new Date(Date.now() - 5_000).toISOString();
  const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

  const dueJobPayloads = [
    {
      workspaceId,
      channelId: liChannelId,
      postType: 'Text',
      topic: 'LinkedIn Text Launch',
      caption: 'Launching AIFeedHQ Slice 5 on LinkedIn!',
      scheduledTime: pastIso,
    },
    {
      workspaceId,
      channelId: liChannelId,
      postType: 'Image',
      topic: 'LinkedIn Image Update',
      caption: 'Visual product roadmap update.',
      mediaUrl: 'https://cdn.example.com/roadmap.png',
      scheduledTime: pastIso,
    },
    {
      workspaceId,
      channelId: xChannelId,
      postType: 'Text',
      topic: 'X Text Thread Starter',
      caption: 'Autonomous multi-channel scheduling is live on X.',
      scheduledTime: pastIso,
    },
    {
      workspaceId,
      channelId: xChannelId,
      postType: 'Long_Video',
      topic: 'X Video Demo',
      caption: 'Watch the 60s workflow demo.',
      mediaUrl: 'https://cdn.example.com/demo.mp4',
      scheduledTime: pastIso,
    },
  ];

  const dueJobIds: string[] = [];
  for (const payload of dueJobPayloads) {
    const res = await apiRequest<{
      ok: boolean;
      data: { job: { _id: string; status: string } };
    }>('/api/v1/posts/schedule', {
      method: 'POST',
      cookie: adminUser.cookie,
      tenantId,
      body: payload,
    });
    assert.equal(res.status, 201, res.rawText);
    assert.equal(res.json.data.job.status, 'QUEUED');
    dueJobIds.push(res.json.data.job._id);
  }

  const futureRes = await apiRequest<{
    ok: boolean;
    data: { job: { _id: string; status: string } };
  }>('/api/v1/posts/schedule', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      channelId: xChannelId,
      postType: 'Text',
      topic: 'Future X Post',
      caption: 'Should stay queued until scheduledTime.',
      scheduledTime: futureIso,
    },
  });
  assert.equal(futureRes.status, 201);
  const futureJobId = futureRes.json.data.job._id;

  // 6. Race 3 concurrent workers draining the queue — each job must run ONCE (zero double-posts)
  const [resA, resB, resC] = await Promise.all([
    drainDuePostJobs('worker-alpha', 25, new Date(), { tenantId }),
    drainDuePostJobs('worker-beta', 25, new Date(), { tenantId }),
    drainDuePostJobs('worker-gamma', 25, new Date(), { tenantId }),
  ]);

  const totalClaimed = resA.claimed + resB.claimed + resC.claimed;
  const totalPublished = resA.published + resB.published + resC.published;
  const totalFailed = resA.failed + resB.failed + resC.failed;
  const claimedIds = [...resA.jobIds, ...resB.jobIds, ...resC.jobIds];

  assert.equal(totalClaimed, 4, `Expected 4 total claimed jobs, got ${totalClaimed}`);
  assert.equal(totalPublished, 4, `Expected 4 published jobs, got ${totalPublished}`);
  assert.equal(totalFailed, 0);
  assert.equal(new Set(claimedIds).size, 4, 'Claimed job IDs must all be unique');
  assert.equal(
    publishedRemoteCalls.length,
    4,
    'External LinkedIn/X APIs must be called exactly once per job',
  );

  // Check DB states
  const processedDocs = await PostLog.find({ _id: { $in: dueJobIds } }).lean();
  assert.equal(processedDocs.length, 4);
  for (const doc of processedDocs) {
    assert.equal(doc.status, 'Published');
    assert.equal(doc.attemptCount, 1);
    assert.ok(doc.fbPostId, 'Remote post ID must be stored in fbPostId');
  }

  const futureDoc = await PostLog.findById(futureJobId).lean();
  assert.equal(futureDoc?.status, 'QUEUED', 'Future scheduled post must remain QUEUED');
  assert.equal(futureDoc?.attemptCount, 0);

  const usageAfterPublish = await UsageLedger.findOne({
    tenantId,
    periodKey: getCurrentPeriodKey(),
  }).lean();
  assert.equal(usageAfterPublish?.postsUsed, 4);

  // 7. Suspended tenant guard inside worker execution
  const suspendQueueRes = await apiRequest<{
    ok: boolean;
    data: { job: { _id: string } };
  }>('/api/v1/posts/schedule', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      channelId: liChannelId,
      postType: 'Text',
      topic: 'Suspended tenant test',
      caption: 'Should fail cleanly in worker',
      scheduledTime: new Date(Date.now() - 1000).toISOString(),
    },
  });
  assert.equal(suspendQueueRes.status, 201);
  const suspendedJobId = suspendQueueRes.json.data.job._id;

  await Tenant.updateOne({ _id: tenantId }, { $set: { status: 'suspended' } });
  const suspendDrain = await drainDuePostJobs('worker-suspend', 10, new Date(), {
    tenantId,
  });
  assert.equal(suspendDrain.failed, 1);
  assert.equal(
    publishedRemoteCalls.length,
    4,
    'Suspended tenant job must not invoke external platform APIs',
  );

  const failedDoc = await PostLog.findById(suspendedJobId).lean();
  assert.equal(failedDoc?.status, 'Failed');
  assert.match(failedDoc?.errorLogs || '', /suspended/i);
});
