import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { ObjectId } from 'mongodb';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
import { getSocialChannelAdapter } from '../channels/registry.js';
import { AiCostTelemetryLog } from '../modules/admin/costTelemetry.model.js';
import { CreditTransaction, CreditWallet, Subscription, UsageLedger } from '../modules/billing/billing.model.js';
import { grantPoolCredits } from '../modules/billing/credit.service.js';
import { SocialChannel } from '../modules/channels/channels.model.js';
import { PostLog } from '../modules/posts/posts.model.js';
import { drainDuePostJobs } from '../modules/posts/posts.service.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `p2-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];
const originalFetch = globalThis.fetch;

// Minimal valid 1x1 PNG buffer
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

let server: http.Server;
let baseUrl = '';

async function apiRequest<T = Record<string, unknown>>(
  path: string,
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

  const res = await originalFetch(`${baseUrl}${path}`, {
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
    await AiCostTelemetryLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await PostLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await SocialChannel.deleteMany({ tenantId: { $in: createdTenantIds } });
    await WorkspaceConfig.deleteMany({ tenantId: { $in: createdTenantIds } });
    await CreditTransaction.deleteMany({ tenantId: { $in: createdTenantIds } });
    await CreditWallet.deleteMany({ tenantId: { $in: createdTenantIds } });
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

test('Phase 2: Multi-platform Carousel adapter capability matrix', () => {
  assert.equal(getSocialChannelAdapter('facebook').supportedPostTypes.has('Carousel'), true);
  assert.equal(getSocialChannelAdapter('instagram').supportedPostTypes.has('Carousel'), true);
  assert.equal(getSocialChannelAdapter('linkedin').supportedPostTypes.has('Carousel'), true);
  assert.equal(getSocialChannelAdapter('tiktok').supportedPostTypes.has('Carousel'), true);
  assert.equal(getSocialChannelAdapter('x').supportedPostTypes.has('Carousel'), true);
  assert.equal(getSocialChannelAdapter('pinterest').supportedPostTypes.has('Carousel'), false);
});

test('Phase 2: Studio Image & Carousel credit debit/refund, policy & multi-platform Carousel publish', async () => {
  const user = await signUpTestUser('creator');
  const meRes = await apiRequest<{ ok: boolean; data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
    cookie: user.cookie,
  });
  const tenantId = meRes.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  const wsRes = await apiRequest<{ ok: boolean; data: { workspace: { id: string } } }>('/api/v1/workspaces', {
    method: 'POST',
    cookie: user.cookie,
    tenantId,
    body: {
      name: `Studio Workspace ${runTag}`,
      aiBrainSource: 'in_app',
      aiBrainText: 'Share clear personal budgeting advice for families.',
    },
  });
  assert.equal(wsRes.status, 201, wsRes.rawText);
  const workspaceId = wsRes.json.data.workspace.id;

  // Upgrade to agency for multi-platform channels (FB + X + Pinterest) + keep 10 seeded credits
  await Subscription.findOneAndUpdate(
    { tenantId },
    { $set: { planCode: 'agency', status: 'active' } },
    { upsert: true },
  );

  // Grant 10 credits cleanly
  await grantPoolCredits({
    tenantId,
    userId: user.id,
    pool: 'topup',
    type: 'admin_adjust',
    action: 'p2_test_seed',
    amount: 10,
    idempotencyKey: `p2-seed-${runTag}`,
    description: 'Phase 2 test seed',
  });

  // 1. Policy block before spending credits
  const blockedRes = await apiRequest<{ ok: boolean; error: { code: string } }>(
    '/api/v1/studio/image/generate',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        topic: 'Online casino gambling bonuses',
        aspectRatio: '1:1',
        headlineMode: 'clean',
      },
    },
  );
  assert.equal(blockedRes.status, 400);
  assert.equal(blockedRes.json.error.code, 'CONTENT_POLICY_VIOLATION');

  // 2. Ownership checkbox enforcement for reference images
  const noOwnerRes = await apiRequest<{ ok: boolean; error: { code: string } }>(
    '/api/v1/studio/image/generate',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        topic: 'Smart saving guide',
        aspectRatio: '4:5',
        referenceImages: [`data:image/png;base64,${TINY_PNG_BASE64}`],
        ownershipConfirmed: false,
      },
    },
  );
  assert.equal(noOwnerRes.status, 400);

  // Mock external AI + social calls via global fetch
  const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const prevRunwareKey = process.env.RUNWARE_API_KEY;
  process.env.OPENROUTER_API_KEY = 'test-or-key';
  process.env.RUNWARE_API_KEY = 'test-rw-key';

  const outboundCalls: string[] = [];
  let xMediaCountInTweet = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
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
                  caption: 'Smart budgeting helps families save consistently every month.',
                  headline: 'Smart Family Saving',
                  imagePrompt: 'Dramatic sunlit coin jar with ledger book on dark wooden desk',
                  scenes: [
                    { visualPrompt: 'Slide 1 coin jar on desk', narration: 'Start Saving', durationSec: 4 },
                    { visualPrompt: 'Slide 2 budget ledger notebook', narration: 'Track Costs', durationSec: 4 },
                    { visualPrompt: 'Slide 3 family education fund', narration: 'Grow Wealth', durationSec: 4 },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('api.runware.ai')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              imageURL: 'https://mock-cdn.local/generated.png',
              cost: 0.005,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('cdn.example.com/')) {
      return new Response(Buffer.from(TINY_PNG_BASE64, 'base64'), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    }

    if (url.includes('api.twitter.com/2/tweets')) {
      const bodyObj = JSON.parse(String(init?.body || '{}')) as {
        media?: { media_ids?: string[] };
      };
      xMediaCountInTweet = bodyObj.media?.media_ids?.length || 0;
      outboundCalls.push(`x:tweet:${xMediaCountInTweet}`);
      return new Response(JSON.stringify({ data: { id: 'tweet-carousel-1' } }), { status: 201 });
    }

    if (url.includes('upload.twitter.com')) {
      outboundCalls.push('x:upload');
      return new Response(JSON.stringify({ media_id_string: `x-mid-${outboundCalls.length}` }), {
        status: 200,
      });
    }

    if (url.includes('graph.facebook.com') && url.endsWith('/photos')) {
      outboundCalls.push('fb:photo');
      return new Response(JSON.stringify({ id: `fb-photo-${outboundCalls.length}` }), { status: 200 });
    }

    if (url.includes('graph.facebook.com') && url.endsWith('/feed')) {
      outboundCalls.push('fb:feed');
      return new Response(JSON.stringify({ id: 'fb-carousel-post-1' }), { status: 200 });
    }

    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    // 3. Studio Image Generate (2:3 Pinterest ratio) -> Debits 1 credit (9 remaining)
    const imgRes = await apiRequest<{
      ok: boolean;
      data: { draft: { aspectRatio: string; imageDataUrl: string }; creditsCharged: number; wallet: { totalBalance: number } };
    }>('/api/v1/studio/image/generate', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        topic: 'Smart monthly budget tips',
        aspectRatio: '2:3',
        headlineMode: 'clean',
        referenceImages: [`data:image/png;base64,${TINY_PNG_BASE64}`],
        ownershipConfirmed: true,
      },
    });
    assert.equal(imgRes.status, 200, imgRes.rawText);
    assert.equal(imgRes.json.data.draft.aspectRatio, '2:3');
    assert.equal(imgRes.json.data.creditsCharged, 1);
    assert.equal(imgRes.json.data.wallet.totalBalance, 9);

    // 4a. Studio Smart Design Carousel (3 slides) -> Debits 1 credit (8 remaining)
    const carSmart3 = await apiRequest<{
      ok: boolean;
      data: {
        mode: string;
        slides: Array<{ index: number; imageDataUrl: string; headline: string }>;
        creditsCharged: number;
        wallet: { totalBalance: number };
      };
    }>('/api/v1/studio/carousel/generate', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        topic: '3 steps to start an emergency fund',
        slideCount: 3,
        mode: 'smart_design',
        aspectRatio: '4:5',
        headlineMode: 'clean',
      },
    });
    assert.equal(carSmart3.status, 200, carSmart3.rawText);
    assert.equal(carSmart3.json.data.mode, 'smart_design');
    assert.equal(carSmart3.json.data.slides.length, 3);
    assert.equal(carSmart3.json.data.creditsCharged, 1);
    assert.equal(carSmart3.json.data.wallet.totalBalance, 8);

    // 4b. Studio Smart Design Carousel (5 slides) -> Debits 2 credits (6 remaining)
    const carSmart5 = await apiRequest<{
      ok: boolean;
      data: {
        mode: string;
        slides: Array<{ index: number; imageDataUrl: string; headline: string }>;
        creditsCharged: number;
        wallet: { totalBalance: number };
      };
    }>('/api/v1/studio/carousel/generate', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        topic: '5 salary rules for Dhaka earners',
        slideCount: 5,
        mode: 'smart_design',
        aspectRatio: '4:5',
        headlineMode: 'clean',
      },
    });
    assert.equal(carSmart5.status, 200, carSmart5.rawText);
    assert.equal(carSmart5.json.data.slides.length, 5);
    assert.equal(carSmart5.json.data.creditsCharged, 2);
    assert.equal(carSmart5.json.data.wallet.totalBalance, 6);

    // 4c. Studio AI Artwork Carousel (3 slides) -> Debits 3 credits (3 remaining)
    const carRes = await apiRequest<{
      ok: boolean;
      data: {
        mode: string;
        slides: Array<{ index: number; imageDataUrl: string; headline: string }>;
        creditsCharged: number;
        wallet: { totalBalance: number };
      };
    }>('/api/v1/studio/carousel/generate', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        topic: '3 steps to start an emergency fund',
        slideCount: 3,
        mode: 'ai_artwork',
        aspectRatio: '4:5',
        headlineMode: 'clean',
      },
    });
    assert.equal(carRes.status, 200, carRes.rawText);
    assert.equal(carRes.json.data.mode, 'ai_artwork');
    assert.equal(carRes.json.data.slides.length, 3);
    assert.equal(carRes.json.data.creditsCharged, 3);
    assert.equal(carRes.json.data.wallet.totalBalance, 3);

    // 5. Connect Facebook & X channels, verify Carousel scheduling + Pinterest rejection
    const fbCh = await apiRequest<{ ok: boolean; data: { channel: { id: string } } }>(
      '/api/v1/channels/connect/facebook',
      {
        method: 'POST',
        cookie: user.cookie,
        tenantId,
        body: {
          workspaceId,
          externalAccountId: `fb-${runTag}`,
          accessToken: 'fb-tok',
          displayName: 'FB Page',
        },
      },
    );
    const xCh = await apiRequest<{ ok: boolean; data: { channel: { id: string } } }>(
      '/api/v1/channels/connect/x',
      {
        method: 'POST',
        cookie: user.cookie,
        tenantId,
        body: { workspaceId, externalAccountId: `x-${runTag}`, accessToken: 'x-tok' },
      },
    );
    const pinCh = await apiRequest<{ ok: boolean; data: { channel: { id: string } } }>(
      '/api/v1/channels/connect/pinterest',
      {
        method: 'POST',
        cookie: user.cookie,
        tenantId,
        body: { workspaceId, externalAccountId: `pin-${runTag}`, accessToken: 'pin-tok' },
      },
    );
    assert.equal(fbCh.status, 201);
    assert.equal(xCh.status, 201);
    assert.equal(pinCh.status, 201);

    // Pinterest Carousel schedule must reject cleanly
    const pinReject = await apiRequest('/api/v1/posts/schedule', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        channelId: pinCh.json.data.channel.id,
        postType: 'Carousel',
        topic: 'Test Carousel',
        mediaUrls: [
          'https://cdn.example.com/s1.png',
          'https://cdn.example.com/s2.png',
        ],
      },
    });
    assert.equal(pinReject.status, 400);

    // Schedule 5-slide Carousel across FB & X (X should slice max 4, FB gets all 5)
    const schedRes = await apiRequest<{ ok: boolean; data: { jobs: Array<{ status: string }> } }>(
      '/api/v1/posts/schedule',
      {
        method: 'POST',
        cookie: user.cookie,
        tenantId,
        body: {
          workspaceId,
          channelIds: [fbCh.json.data.channel.id, xCh.json.data.channel.id],
          postType: 'Carousel',
          topic: '5-Slide Emergency Fund Guide',
          caption: 'Swipe through all 5 saving tips.',
          mediaUrl: 'https://cdn.example.com/s1.png',
          mediaUrls: [
            'https://cdn.example.com/s1.png',
            'https://cdn.example.com/s2.png',
            'https://cdn.example.com/s3.png',
            'https://cdn.example.com/s4.png',
            'https://cdn.example.com/s5.png',
          ],
          scheduledTime: new Date(Date.now() - 5000).toISOString(),
        },
      },
    );
    assert.equal(schedRes.status, 201, schedRes.rawText);

    const drained = await drainDuePostJobs(`p2-worker-${runTag}`, 10, new Date(), { tenantId });
    assert.equal(drained.published, 2);
    assert.equal(xMediaCountInTweet, 4, 'X must publish max 4 images on a 5-slide carousel');
    assert.ok(outboundCalls.includes('fb:feed'), 'Facebook must post attached_media feed item');
  } finally {
    if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
    if (prevRunwareKey === undefined) delete process.env.RUNWARE_API_KEY;
    else process.env.RUNWARE_API_KEY = prevRunwareKey;
  }
});
