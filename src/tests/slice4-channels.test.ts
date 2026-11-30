import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { ObjectId } from 'mongodb';
import { createApp } from '../app.js';
import { getSocialChannelAdapter } from '../channels/registry.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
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
import { MessengerConversation } from '../modules/interactions/conversation.model.js';
import { InteractionLog } from '../modules/interactions/interactions.model.js';
import { PostLog } from '../modules/posts/posts.model.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { processMetaSocialWebhook } from '../modules/webhooks/webhooks.service.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `slice4-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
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
    json = rawText ? (JSON.parse(rawText) as T) : ({} as T);
  } catch {
    json = {} as T;
  }

  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] })
    .getSetCookie;
  const setCookies =
    typeof getSetCookie === 'function' ? getSetCookie.call(res.headers) : [];
  return { status: res.status, json, rawText, setCookies };
}

async function signUpTestUser(label: string) {
  const email = `${runTag}-${label}@example.test`;
  const res = await apiRequest<{ user?: { id: string; email: string; name: string } }>(
    '/api/auth/sign-up/email',
    {
      method: 'POST',
      body: { email, name: `Test ${label}`, password: 'TestPassword!12345' },
    },
  );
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
  await new Promise<void>((resolve) => {
    server.once('listening', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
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
    await InteractionLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await MessengerConversation.deleteMany({ tenantId: { $in: createdTenantIds } });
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

test('Slice 4: Unified SocialChannel (Facebook + Instagram), publishing, webhooks, loop guard & quota', async () => {
  const adminUser = await signUpTestUser('channel-admin');
  const memberUser = await signUpTestUser('channel-member');

  const meRes = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: adminUser.cookie });
  assert.equal(meRes.status, 200);
  const tenantId = meRes.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  await apiRequest(`/api/v1/tenants/${tenantId}/members`, {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: { email: memberUser.email, role: 'TENANT_MEMBER' },
  });

  // 1. Create a workspace with Google Doc Brain ID
  const wsRes = await apiRequest<{
    ok: boolean;
    data: { workspace: { id: string } };
  }>('/api/v1/workspaces', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      name: 'Brand Multi-Channel Hub',
      googleDocBrainId: `doc-${runTag}`,
    },
  });
  assert.equal(wsRes.status, 201);
  const workspaceId = wsRes.json.data.workspace.id;

  // 2. Connect Facebook Page + Instagram Business Account inside the same workspace
  const fbExternalId = `fb_page_${runTag}`;
  const igExternalId = `ig_biz_${runTag}`;
  const fbSecretToken = `FB_TOKEN_${runTag}`;
  const igSecretToken = `IG_TOKEN_${runTag}`;

  const fbConn = await apiRequest<{
    ok: boolean;
    data: { channel: { id: string; platform: string; hasAccessToken: boolean } };
  }>('/api/v1/channels/connect/facebook', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      externalAccountId: fbExternalId,
      displayName: 'AIFeedHQ FB Page',
      accessToken: fbSecretToken,
      autoPostEnabled: true,
      autoCommentReplyEnabled: true,
      autoInboxReplyEnabled: true,
    },
  });
  assert.equal(fbConn.status, 201);
  assert.equal(fbConn.json.data.channel.platform, 'facebook');
  assert.equal(fbConn.json.data.channel.hasAccessToken, true);
  assert.ok(!fbConn.rawText.includes(fbSecretToken), 'Token must be masked');

  const igConn = await apiRequest<{
    ok: boolean;
    data: { channel: { id: string; platform: string; supportedPostTypes: string[] } };
  }>('/api/v1/channels/connect/instagram', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      externalAccountId: igExternalId,
      displayName: '@aifeedhq_ig',
      accessToken: igSecretToken,
      autoPostEnabled: true,
      autoCommentReplyEnabled: true,
      autoInboxReplyEnabled: true,
    },
  });
  assert.equal(igConn.status, 201);
  assert.equal(igConn.json.data.channel.platform, 'instagram');
  assert.ok(igConn.json.data.channel.supportedPostTypes.includes('Carousel'));
  const igChannelId = igConn.json.data.channel.id;

  // Verify TENANT_MEMBER can list channels, cannot connect or update
  const memberList = await apiRequest<{
    ok: boolean;
    data: { channels: Array<{ id: string }> };
  }>(`/api/v1/channels?workspaceId=${workspaceId}`, {
    cookie: memberUser.cookie,
    tenantId,
  });
  assert.equal(memberList.status, 200);
  assert.equal(memberList.json.data.channels.length, 2);

  const memberToggleDeny = await apiRequest(`/api/v1/channels/${igChannelId}`, {
    method: 'PATCH',
    cookie: memberUser.cookie,
    tenantId,
    body: { autoPostEnabled: false },
  });
  assert.equal(memberToggleDeny.status, 403);

  // Free plan maxChannels = 2 -> 3rd channel rejected with 402 QUOTA_EXCEEDED
  const thirdChannel = await apiRequest<{
    ok: boolean;
    error: { code: string };
  }>('/api/v1/channels/connect/facebook', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      externalAccountId: `fb_extra_${runTag}`,
      accessToken: 'extra-token',
    },
  });
  assert.equal(thirdChannel.status, 402);
  assert.equal(thirdChannel.json.error.code, 'QUOTA_EXCEEDED');

  // 3. Unsupported format on Instagram (Text) rejected BEFORE spending AI/quota
  await ensureTenantBillingState(tenantId);
  const badFormatRes = await apiRequest('/api/v1/content/generate', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: {
      workspaceId,
      channelId: igChannelId,
      postType: 'Text',
      topic: 'Should reject before quota',
    },
  });
  assert.equal(badFormatRes.status, 400);
  const periodKey = getCurrentPeriodKey();
  const ledgerBefore = await UsageLedger.findOne({ tenantId, periodKey });
  assert.equal(ledgerBefore?.postsUsed, 0, 'Unsupported channel format must spend 0 quota');

  // 4. Test SocialChannelAdapter publishing for Facebook & Instagram (mocking Meta Graph + LLM)
  let llmCalls = 0;
  let metaCalls = 0;
  process.env.OPENROUTER_API_KEY = 'or-mock-key-for-slice4-test';
  process.env.META_APP_SECRET = 'meta_secret_slice4_test';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.startsWith('https://openrouter.ai/')) {
      llmCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'AI reply from Slice 4 test!' } }],
        }),
        { status: 200 },
      );
    }
    if (urlStr.startsWith('https://graph.facebook.com/')) {
      metaCalls += 1;
      if (urlStr.includes('/media_publish')) {
        return new Response(JSON.stringify({ id: `ig_pub_${runTag}` }), { status: 200 });
      }
      if (urlStr.includes('/media')) {
        return new Response(JSON.stringify({ id: `ig_cont_${runTag}` }), { status: 200 });
      }
      if (urlStr.includes('/replies') || urlStr.includes('/comments')) {
        return new Response(JSON.stringify({ id: `reply_${metaCalls}` }), { status: 200 });
      }
      if (urlStr.includes('/messages')) {
        return new Response(JSON.stringify({ message_id: `msg_${metaCalls}` }), {
          status: 200,
        });
      }
      if (urlStr.includes('/feed')) {
        return new Response(JSON.stringify({ id: `fb_pub_${runTag}` }), { status: 200 });
      }
      return new Response(JSON.stringify({ message: 'Mock post caption' }), { status: 200 });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const fbAdapter = getSocialChannelAdapter('facebook');
  const igAdapter = getSocialChannelAdapter('instagram');

  const fbPub = await fbAdapter.publishPost(
    {
      id: fbConn.json.data.channel.id,
      platform: 'facebook',
      externalAccountId: fbExternalId,
      displayName: 'FB',
    },
    fbSecretToken,
    {
      postType: 'Text',
      topic: 'Hello FB',
      caption: 'Hello Facebook World',
      mediaPath: '',
      mediaUrl: '',
      scheduledTime: new Date(),
    },
  );
  assert.equal(fbPub.remotePostId, `fb_pub_${runTag}`);

  const igPub = await igAdapter.publishPost(
    {
      id: igChannelId,
      platform: 'instagram',
      externalAccountId: igExternalId,
      displayName: '@aifeedhq_ig',
    },
    igSecretToken,
    {
      postType: 'Carousel',
      topic: 'IG Carousel',
      caption: 'Slide 1 & 2',
      mediaPath: '',
      mediaUrl: 'https://cdn.example.com/1.jpg',
      mediaUrls: ['https://cdn.example.com/1.jpg', 'https://cdn.example.com/2.jpg'],
      scheduledTime: new Date(),
    },
  );
  assert.equal(igPub.remotePostId, `ig_pub_${runTag}`);

  // 5. Seed Google Doc Brain cache before firing live webhook endpoint
  const { cacheSetJson } = await import('../config/redis.js');
  await cacheSetJson(
    `brain:${tenantId}:doc-${runTag}`,
    {
      documentId: `doc-${runTag}`,
      title: 'Test Brain',
      content: 'Reply warmly in 1 sentence.',
      fetchedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    300,
  );

  // Webhook signature check + Instagram self-loop guard + IG Comment/DM + Facebook Comment + Deduplication
  const igWebhookBody = JSON.stringify({
    object: 'instagram',
    entry: [
      {
        id: igExternalId,
        changes: [
          {
            field: 'comments',
            value: {
              id: `ig_self_comment_${runTag}`,
              text: 'Own reply should be ignored',
              from: { id: igExternalId, username: 'aifeedhq_ig' },
              media: { id: `ig_media_${runTag}` },
            },
          },
          {
            field: 'comments',
            value: {
              id: `ig_user_comment_${runTag}`,
              text: 'Price please?',
              from: { id: 'cust_ig_1', username: 'buyer_bd' },
              media: { id: `ig_media_${runTag}` },
            },
          },
        ],
        messaging: [
          {
            sender: { id: 'cust_ig_dm_1' },
            recipient: { id: igExternalId },
            message: { mid: `ig_dm_${runTag}`, text: 'Do you deliver to Dhaka?' },
          },
        ],
      },
    ],
  });

  // Invalid signature -> 401
  const badSigRes = await apiRequest('/api/v1/webhooks/social/instagram', {
    method: 'POST',
    headers: { 'x-hub-signature-256': 'sha256=invalid' },
    rawBody: igWebhookBody,
  });
  assert.equal(badSigRes.status, 401);

  // Valid signature -> 200 EVENT_RECEIVED
  const validSig =
    'sha256=' +
    crypto
      .createHmac('sha256', process.env.META_APP_SECRET)
      .update(igWebhookBody)
      .digest('hex');

  const okWebhookRes = await apiRequest('/api/v1/webhooks/social/instagram', {
    method: 'POST',
    headers: { 'x-hub-signature-256': validSig },
    rawBody: igWebhookBody,
  });
  assert.equal(okWebhookRes.status, 200);

  // Wait for async webhook processing, then replay exact same IG payload -> deduplicated!
  await new Promise((r) => setTimeout(r, 500));
  await processMetaSocialWebhook('instagram', JSON.parse(igWebhookBody));

  // Process a Facebook comment webhook for the same workspace/tenant -> unified quota!
  await processMetaSocialWebhook('facebook', {
    object: 'page',
    entry: [
      {
        id: fbExternalId,
        changes: [
          {
            field: 'feed',
            value: {
              item: 'comment',
              verb: 'add',
              comment_id: `fb_user_comment_${runTag}`,
              post_id: `fb_post_${runTag}`,
              message: 'How to order?',
              from: { id: 'cust_fb_1', name: 'FB User' },
            },
          },
        ],
      },
    ],
  });

  const logs = await InteractionLog.find({ tenantId }).lean();
  // Exactly 3 logs: 1 IG comment + 1 IG DM + 1 FB comment (self-comment ignored, replay deduplicated!)
  assert.equal(logs.length, 3, `Expected 3 interaction logs, got ${logs.length}`);
  assert.ok(logs.some((l) => l.platform === 'instagram' && l.type === 'comment'));
  assert.ok(logs.some((l) => l.platform === 'instagram' && l.type === 'message'));
  assert.ok(logs.some((l) => l.platform === 'facebook' && l.type === 'comment'));
  assert.ok(!logs.some((l) => l.externalEventId === `ig_self_comment_${runTag}`));

  const ledgerAfter = await UsageLedger.findOne({ tenantId, periodKey });
  assert.equal(
    ledgerAfter?.repliesUsed,
    3,
    'Unified reply quota must count FB + IG replies once each',
  );
  assert.equal(llmCalls, 3);
});
