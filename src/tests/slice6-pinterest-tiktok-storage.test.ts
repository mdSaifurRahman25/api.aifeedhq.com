import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ObjectId } from 'mongodb';
import { createApp } from '../app.js';
import { listSupportedChannelPlatforms } from '../channels/registry.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
import { uploadMediaToObjectStorage } from '../core/storage.js';
import {
  PaymentTransaction,
  Subscription,
  UsageLedger,
} from '../modules/billing/billing.model.js';
import {
  checkFfmpegAvailable,
  renderImageWithHeadlineOverlay,
  resolveFfmpegBinary,
  sanitizeHeadlineForOverlay,
} from '../modules/content/ffmpeg.service.js';
import {
  DEFAULT_RUNWARE_MODELS,
  generateImage,
  getRunwareModelChain,
  sanitizeImagePromptForDiffusion,
} from '../modules/content/imageGenerator.service.js';
import { PlatformSettings } from '../modules/admin/platformSettings.model.js';
import { invalidateAiPlatformSettingsCache } from '../modules/admin/platformSettings.service.js';
import {
  ensureTenantBillingState,
  getCurrentPeriodKey,
} from '../modules/billing/quota.service.js';
import { SocialChannel } from '../modules/channels/channels.model.js';
import { PostLog } from '../modules/posts/posts.model.js';
import { drainDuePostJobs } from '../modules/posts/posts.service.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `slice6-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

let server: http.Server;
let baseUrl = '';
const originalFetch = globalThis.fetch;

const savedEnvKeys = [
  'OBJECT_STORAGE_ENDPOINT',
  'OBJECT_STORAGE_REGION',
  'OBJECT_STORAGE_BUCKET',
  'OBJECT_STORAGE_ACCESS_KEY_ID',
  'OBJECT_STORAGE_SECRET_ACCESS_KEY',
  'OBJECT_STORAGE_PUBLIC_BASE_URL',
  'TIKTOK_CLIENT_SECRET',
  'TIKTOK_DEFAULT_PRIVACY',
] as const;
const originalEnv = Object.fromEntries(
  savedEnvKeys.map((k) => [k, process.env[k]]),
);

async function apiRequest<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: string;
    cookie?: string;
    tenantId?: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  } = {},
): Promise<{ status: number; json: T; rawText: string; setCookies: string[] }> {
  const headers: Record<string, string> = {
    Origin: getAllowedOrigins()[0] || 'http://localhost:3000',
    ...(options.headers || {}),
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.tenantId) headers['X-Tenant-Id'] = options.tenantId;
  if (options.body !== undefined || options.rawBody !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await originalFetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body:
      options.rawBody !== undefined
        ? options.rawBody
        : options.body !== undefined
          ? JSON.stringify(options.body)
          : undefined,
  });

  const rawText = await res.text();
  let json = {} as T;
  try {
    json = (rawText ? JSON.parse(rawText) : {}) as T;
  } catch {
    // non-JSON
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
  assert.equal(res.status, 200, res.rawText);
  const userId = res.json.user?.id;
  assert.ok(userId);
  createdUserIds.push(userId);
  return {
    userId,
    email,
    cookie: cookieFromSetCookies(res.setCookies),
  };
}

function signTikTokWebhook(rawBody: string, secret: string, ts = '1732980000'): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${ts}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${ts},s=${sig}`;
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
  for (const key of savedEnvKeys) {
    if (originalEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalEnv[key];
    }
  }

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

test('Slice 6: Cloudflare R2 SigV4 object storage, all 6 SocialChannel platforms (Pinterest & TikTok), and TikTok webhook security', async () => {
  // 0. All 6 platforms registered
  const platforms = listSupportedChannelPlatforms();
  assert.deepEqual(
    platforms.sort(),
    ['facebook', 'instagram', 'linkedin', 'pinterest', 'tiktok', 'x'],
  );

  // Mock R2, CDN, Pinterest API v5, and TikTok v2 API
  const r2Uploads: Array<{ url: string; auth: string; sha256: string }> = [];
  const tiktokBodies: Array<Record<string, unknown>> = [];
  let pinSeq = 0;
  let tikSeq = 0;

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

    // Cloudflare R2 PUT upload
    if (url.startsWith('https://cf-account.r2.cloudflarestorage.com/')) {
      const headers = (init?.headers || {}) as Record<string, string>;
      r2Uploads.push({
        url,
        auth: headers.Authorization || headers.authorization || '',
        sha256: headers['x-amz-content-sha256'] || '',
      });
      return new Response(null, { status: 200, headers: { etag: '"r2-etag-1"' } });
    }

    // CDN media fetch
    if (url.startsWith('https://cdn.aifeedhq.com/')) {
      return new Response(new Uint8Array([9, 8, 7, 6]), { status: 200 });
    }

    // Pinterest API v5
    if (url === 'https://api.pinterest.com/v5/user_account') {
      return new Response(
        JSON.stringify({ username: 'aifeedhq_pins', business_name: 'AIFeedHQ' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.startsWith('https://api.pinterest.com/v5/boards/')) {
      return new Response(JSON.stringify({ id: 'board-999', name: 'Product Launches' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === 'https://api.pinterest.com/v5/media') {
      return new Response(
        JSON.stringify({
          media_id: 'pin-media-vid-1',
          upload_url: 'https://pinterest-upload.example/s3',
          upload_parameters: { key: 'uploads/video.mp4', policy: 'mock-policy' },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === 'https://pinterest-upload.example/s3') {
      return new Response(null, { status: 204 });
    }
    if (url === 'https://api.pinterest.com/v5/pins') {
      pinSeq += 1;
      return new Response(JSON.stringify({ id: `pin-${runTag}-${pinSeq}` }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // TikTok Open API v2
    if (url.startsWith('https://open.tiktokapis.com/v2/user/info/')) {
      return new Response(
        JSON.stringify({
          data: { user: { open_id: 'tt-open-777', display_name: 'AIFeedHQ TikTok' } },
          error: { code: 'ok' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (
      url === 'https://open.tiktokapis.com/v2/post/publish/video/init/' ||
      url === 'https://open.tiktokapis.com/v2/post/publish/content/init/'
    ) {
      tikSeq += 1;
      if (typeof init?.body === 'string') {
        tiktokBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Response(
        JSON.stringify({
          data: { publish_id: `tt-pub-${runTag}-${tikSeq}` },
          error: { code: 'ok' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    throw new Error(`Unexpected fetch URL in slice6 test: ${url}`);
  }) as typeof fetch;

  // 1. Verify Cloudflare R2 AWS SigV4 upload
  process.env.OBJECT_STORAGE_ENDPOINT = 'https://cf-account.r2.cloudflarestorage.com';
  process.env.OBJECT_STORAGE_REGION = 'auto';
  process.env.OBJECT_STORAGE_BUCKET = 'aifeedhq-media';
  process.env.OBJECT_STORAGE_ACCESS_KEY_ID = 'r2-test-key-id';
  process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY = 'r2-test-secret-key';
  process.env.OBJECT_STORAGE_PUBLIC_BASE_URL = 'https://cdn.aifeedhq.com';

  const uploadedR2 = await uploadMediaToObjectStorage({
    buffer: Buffer.from('mock-video-bytes', 'utf8'),
    key: `videos/${runTag}-reel.mp4`,
    contentType: 'video/mp4',
  });
  assert.equal(uploadedR2.provider, 'r2');
  assert.equal(uploadedR2.url, `https://cdn.aifeedhq.com/videos/${runTag}-reel.mp4`);
  assert.equal(r2Uploads.length, 1);
  assert.match(r2Uploads[0].auth, /^AWS4-HMAC-SHA256 Credential=r2-test-key-id\//);
  assert.match(r2Uploads[0].sha256, /^[a-f0-9]{64}$/);

  const uploadedImageR2 = await uploadMediaToObjectStorage({
    buffer: Buffer.from('mock-png-bytes', 'utf8'),
    key: `images/${runTag}-pin.png`,
    contentType: 'image/png',
  });
  assert.equal(uploadedImageR2.url, `https://cdn.aifeedhq.com/images/${runTag}-pin.png`);

  // 2. Setup tenant + workspace
  const adminUser = await signUpTestUser('slice6-admin');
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
      name: `Slice 6 WS ${runTag}`,
      googleDocBrainId: '',
      googleSheetId: '',
    },
  });
  assert.equal(wsRes.status, 201);
  const workspaceId = wsRes.json.data.workspace.id;

  // 3. Plan gating: growth plan allows facebook/instagram/linkedin/x, must block pinterest/tiktok
  await ensureTenantBillingState(tenantId);
  await Subscription.updateOne(
    { tenantId },
    { $set: { planCode: 'growth', status: 'active' } },
  );
  const blockedPin = await apiRequest('/api/v1/channels/connect/pinterest', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      externalAccountId: 'board-999',
      accessToken: 'pin-token-1',
    },
  });
  assert.equal(blockedPin.status, 402, 'Growth plan must block Pinterest');

  // Upgrade to agency plan (allows all 6 platforms)
  await Subscription.updateOne(
    { tenantId },
    { $set: { planCode: 'agency', status: 'active' } },
  );
  await UsageLedger.updateOne(
    { tenantId, periodKey: getCurrentPeriodKey() },
    { $set: { postLimit: 1000, replyLimit: 10000 } },
  );

  // Connect Pinterest and TikTok with provider verification enabled
  const pinConnect = await apiRequest<{
    ok: boolean;
    data: { channel: { id: string; displayName: string } };
  }>('/api/v1/channels/connect/pinterest', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      externalAccountId: 'board-999',
      accessToken: 'pin-token-1',
      verifyWithProvider: true,
    },
  });
  assert.equal(pinConnect.status, 201, pinConnect.rawText);
  assert.equal(pinConnect.json.data.channel.displayName, 'Product Launches');
  const pinChannelId = pinConnect.json.data.channel.id;

  const tikConnect = await apiRequest<{
    ok: boolean;
    data: { channel: { id: string; displayName: string; externalAccountId: string } };
  }>('/api/v1/channels/connect/tiktok', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      externalAccountId: 'tt-open-777',
      accessToken: 'tt-token-1',
      verifyWithProvider: true,
    },
  });
  assert.equal(tikConnect.status, 201, tikConnect.rawText);
  assert.equal(tikConnect.json.data.channel.displayName, 'AIFeedHQ TikTok');
  const tikChannelId = tikConnect.json.data.channel.id;

  // 4. Reject unsupported Text on Pinterest before spending quota
  const badPin = await apiRequest('/api/v1/posts/schedule', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      channelId: pinChannelId,
      postType: 'Text',
      topic: 'Text-only not valid on Pinterest',
      caption: 'Should be rejected',
    },
  });
  assert.equal(badPin.status, 400);

  // 5. Schedule Pinterest Image Pin, Pinterest Long_Video Pin, TikTok Reel (R2 URL), TikTok Image (R2 URL)
  // Schedule +90s ahead and drain with +120s cutoff so external cron workers on shared DB cannot steal test jobs
  const pastIso = new Date(Date.now() + 90_000).toISOString();
  const jobsToQueue = [
    {
      workspaceId,
      channelId: pinChannelId,
      postType: 'Image',
      topic: 'Pinterest R2 Image Pin',
      caption: 'Automated visual workflow pin.',
      mediaUrl: uploadedImageR2.url,
      scheduledTime: pastIso,
    },
    {
      workspaceId,
      channelId: pinChannelId,
      postType: 'Long_Video',
      topic: 'Pinterest Video Pin',
      caption: 'High-retention demo video.',
      mediaUrl: uploadedR2.url,
      scheduledTime: pastIso,
    },
    {
      workspaceId,
      channelId: tikChannelId,
      postType: 'Reel',
      topic: 'TikTok R2 Reel',
      caption: 'Autonomous short video via Cloudflare R2!',
      mediaUrl: uploadedR2.url,
      scheduledTime: pastIso,
    },
    {
      workspaceId,
      channelId: tikChannelId,
      postType: 'Image',
      topic: 'TikTok Photo Post',
      caption: 'R2 CDN powered photo post.',
      mediaUrl: uploadedImageR2.url,
      scheduledTime: pastIso,
    },
  ];

  const scheduledIds: string[] = [];
  for (const job of jobsToQueue) {
    const res = await apiRequest<{
      ok: boolean;
      data: { job: { _id: string } };
    }>('/api/v1/posts/schedule', {
      method: 'POST',
      cookie: adminUser.cookie,
      tenantId,
      body: job,
    });
    assert.equal(res.status, 201, res.rawText);
    scheduledIds.push(res.json.data.job._id);
  }

  const drainRes = await drainDuePostJobs(
    'worker-slice6',
    25,
    new Date(Date.now() + 120_000),
    { tenantId },
  );
  assert.equal(drainRes.claimed, 4);
  assert.equal(drainRes.published, 4);
  assert.equal(drainRes.failed, 0);

  // Verify TikTok used PULL_FROM_URL with our R2 CDN URLs
  assert.equal(tiktokBodies.length, 2);
  const tikSources = tiktokBodies.map(
    (b) => (b.source_info as { source?: string })?.source,
  );
  assert.deepEqual(tikSources, ['PULL_FROM_URL', 'PULL_FROM_URL']);

  // 6. Verify TikTok webhook HMAC signature enforcement + idempotent completion update
  process.env.TIKTOK_CLIENT_SECRET = 'tt-webhook-secret-xyz';
  const tikPostDoc = await PostLog.findById(scheduledIds[2]).lean();
  assert.ok(tikPostDoc?.fbPostId);

  const ttPayloadObj = {
    event: 'post.publish.complete',
    create_time: 1732980001,
    user_openid: 'tt-open-777',
    content: JSON.stringify({
      publish_id: tikPostDoc.fbPostId,
      post_id: `tt-live-video-${runTag}`,
    }),
  };
  const ttRaw = JSON.stringify(ttPayloadObj);

  // Bad signature -> 401
  const badWebhookRes = await apiRequest('/api/v1/webhooks/social/tiktok', {
    method: 'POST',
    headers: { 'TikTok-Signature': 't=1732980000,s=deadbeef' },
    rawBody: ttRaw,
  });
  assert.equal(badWebhookRes.status, 401);

  // Valid signature -> 200 and updates PostLog.fbPostId
  const goodWebhookRes = await apiRequest('/api/v1/webhooks/social/tiktok', {
    method: 'POST',
    headers: {
      'TikTok-Signature': signTikTokWebhook(ttRaw, 'tt-webhook-secret-xyz'),
    },
    rawBody: ttRaw,
  });
  assert.equal(goodWebhookRes.status, 200);

  // Poll briefly for async webhook processor
  let updatedFbPostId = '';
  for (let i = 0; i < 20; i += 1) {
    const refreshed = await PostLog.findById(scheduledIds[2]).lean();
    updatedFbPostId = refreshed?.fbPostId || '';
    if (updatedFbPostId === `tt-live-video-${runTag}`) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(updatedFbPostId, `tt-live-video-${runTag}`);

  // 8. Verify Runware 3-model cheap+quality fallback chain (model 1 -> model 2 -> model 3)
  const prevRunwareKey = process.env.RUNWARE_API_KEY;
  const prevRunwareModel = process.env.RUNWARE_MODEL;
  const prevRunwareFallbacks = process.env.RUNWARE_FALLBACK_MODELS;
  const prevFetch = globalThis.fetch;
  const prevSettingsDoc = await PlatformSettings.findOne({ key: 'ai_models' }).lean();
  await PlatformSettings.deleteOne({ key: 'ai_models' });
  invalidateAiPlatformSettingsCache();

  process.env.RUNWARE_API_KEY = 'rw-test-key';
  delete process.env.RUNWARE_MODEL;
  delete process.env.RUNWARE_FALLBACK_MODELS;

  const expectedChain = getRunwareModelChain();
  assert.deepEqual(
    expectedChain,
    DEFAULT_RUNWARE_MODELS.map((m) => m.id),
  );
  assert.deepEqual(expectedChain, [
    'bytedance:seedream@5.5',
    'meta:muse@image',
    'openai:gpt-image@2',
    'google:4@3',
  ]);
  assert.equal(expectedChain.length, 4);

  const triedModels: string[] = [];
  const capturedPrompts: string[] = [];
  const capturedPayloads: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === 'https://api.runware.ai/v1') {
      const payload = JSON.parse(String(init?.body || '[]')) as Array<Record<string, unknown>>;
      const first = payload[0] || {};
      const model = typeof first.model === 'string' ? first.model : '';
      triedModels.push(model);
      capturedPayloads.push(first);
      if (typeof first.positivePrompt === 'string') {
        capturedPrompts.push(first.positivePrompt);
      }

      if (model === expectedChain[0]) {
        return new Response('Upstream model overloaded', { status: 503 });
      }
      if (model === expectedChain[1]) {
        return new Response(
          JSON.stringify({ errors: [{ message: 'Temporary quota spike on secondary model' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (model === expectedChain[2]) {
        return new Response('Rate limited on tertiary model', { status: 429 });
      }
      if (model === expectedChain[3]) {
        return new Response(
          JSON.stringify({ data: [{ imageURL: 'https://cdn.runware.mock/generated.png' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
    }
    if (url === 'https://cdn.runware.mock/generated.png') {
      return new Response(Buffer.from('mock-runware-png-bytes', 'utf8'), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    }
    return prevFetch(input, init);
  }) as typeof fetch;

  const sanitizedSample = sanitizeImagePromptForDiffusion('সঞ্চয়পত্র নাকি ব্যাংক FDR?');
  assert.equal(/[\u0980-\u09FF]/.test(sanitizedSample), false);

  const sanitizedNoPig = sanitizeImagePromptForDiffusion(
    'Pink piggy bank with pig icon next to coins',
  );
  assert.ok(sanitizedNoPig.includes('clear glass savings jar with gold coins'));
  assert.ok(sanitizedNoPig.includes('gold savings coins icon next to coins'));
  assert.ok(/no pigs, no piggy banks/i.test(sanitizedNoPig));

  const tempOut = path.join(os.tmpdir(), `rw-fallback-${runTag}.png`);
  try {
    const imgResult = await generateImage({
      prompt: 'সঞ্চয়পত্র নাকি ব্যাংক FDR — clean gold coin growth illustration',
      aspectRatio: '1:1',
      outputFilePath: tempOut,
    });
    assert.deepEqual(triedModels, expectedChain);
    assert.equal(
      capturedPrompts.every(
        (p) => !/[\u0980-\u09FF]/.test(p) && /text-free|no text|free of text captions/i.test(p),
      ),
      true,
    );
    assert.equal(
      capturedPayloads.every(
        (p) =>
          p.steps === undefined &&
          p.CFGScale === undefined &&
          p.negativePrompt === undefined,
      ),
      true,
      'Proprietary Runware models must not receive FLUX steps/CFGScale/negativePrompt params',
    );
    const metaMusePayload = capturedPayloads.find((p) => p.model === 'meta:muse@image');
    assert.equal(metaMusePayload?.width, 1600);
    assert.equal(metaMusePayload?.height, 1600);
    assert.equal(imgResult.provider, 'runware');
    assert.equal(imgResult.model, expectedChain[3]);
    const written = await fs.readFile(tempOut, 'utf8');
    assert.equal(written, 'mock-runware-png-bytes');

    // 9. Verify zero-cost FFmpeg HarfBuzz/libass Bengali headline overlay when FFmpeg is installed
    assert.equal(
      sanitizeHeadlineForOverlay('সঞ্চয়পত্র বনাম FDR 🔥 #finance'),
      'সঞ্চয়পত্র বনাম FDR',
    );
    const ffCheck = await checkFfmpegAvailable();
    if (ffCheck.available) {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      const overlayTempDir = path.join(os.tmpdir(), `rw-overlay-${runTag}`);
      const basePng = path.join(overlayTempDir, 'base.png');
      const outPng = path.join(overlayTempDir, 'out.png');
      await fs.mkdir(overlayTempDir, { recursive: true });
      try {
        await execFileAsync(resolveFfmpegBinary(), [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=0x1D293D:s=1024x1024',
          '-frames:v',
          '1',
          basePng,
        ]);
        const didOverlay = await renderImageWithHeadlineOverlay({
          imagePath: basePng,
          headline: 'সঞ্চয়পত্র, ব্যাংক FDR নাকি ট্রেজারি বিল?',
          outputPath: outPng,
          tempDir: overlayTempDir,
        });
        assert.equal(didOverlay, true);
        const outBytes = await fs.readFile(outPng);
        assert.ok(outBytes.byteLength > 500);
        assert.equal(outBytes.subarray(0, 4).toString('hex'), '89504e47');
      } finally {
        await fs.rm(overlayTempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  } finally {
    await fs.rm(tempOut, { force: true }).catch(() => undefined);
    globalThis.fetch = prevFetch;
    if (prevRunwareKey === undefined) delete process.env.RUNWARE_API_KEY;
    else process.env.RUNWARE_API_KEY = prevRunwareKey;
    if (prevRunwareModel === undefined) delete process.env.RUNWARE_MODEL;
    else process.env.RUNWARE_MODEL = prevRunwareModel;
    if (prevRunwareFallbacks === undefined) delete process.env.RUNWARE_FALLBACK_MODELS;
    else process.env.RUNWARE_FALLBACK_MODELS = prevRunwareFallbacks;
    if (prevSettingsDoc) {
      const { _id: _omitId, ...rest } = prevSettingsDoc;
      void _omitId;
      await PlatformSettings.findOneAndUpdate(
        { key: 'ai_models' },
        { $set: rest },
        { upsert: true },
      );
    } else {
      await PlatformSettings.deleteOne({ key: 'ai_models' });
    }
    invalidateAiPlatformSettingsCache();
  }
});
