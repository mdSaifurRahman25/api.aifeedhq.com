import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { ObjectId } from 'mongodb';
import Stripe from 'stripe';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis, consumeRateLimit } from '../config/redis.js';
import { AppError } from '../core/errors.js';
import {
  PaymentTransaction,
  Subscription,
  UsageLedger,
} from '../modules/billing/billing.model.js';
import { creditVerifiedPayment } from '../modules/billing/billing.service.js';
import {
  assertChannelQuotaAvailable,
  assertWorkspaceQuotaAvailable,
  ensureTenantBillingState,
  getCurrentPeriodKey,
  reservePostQuota,
  reserveReplyQuota,
  SUPER_ADMIN_UNLIMITED_LIMIT,
} from '../modules/billing/quota.service.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `slice3-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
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

test('Slice 3: Atomic quota concurrency, RBAC billing guard, EPS & Stripe idempotency', async () => {
  const adminUser = await signUpTestUser('billing-admin');
  const memberUser = await signUpTestUser('billing-member');

  const meRes = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: adminUser.cookie });
  assert.equal(meRes.status, 200);
  const tenantId = meRes.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  // Invite memberUser as TENANT_MEMBER
  const invRes = await apiRequest(`/api/v1/tenants/${tenantId}/members`, {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: { email: memberUser.email, role: 'TENANT_MEMBER' },
  });
  assert.equal(invRes.status, 201);

  // 1. Public plans endpoint
  const plansRes = await apiRequest<{
    ok: boolean;
    data: { plans: Array<{ code: string }> };
  }>('/api/v1/billing/plans');
  assert.equal(plansRes.status, 200);
  assert.ok(plansRes.json.data.plans.some((p) => p.code === 'free'));
  assert.ok(plansRes.json.data.plans.some((p) => p.code === 'starter'));

  // 2. RBAC: TENANT_MEMBER can read summary, cannot checkout/portal/verify
  const memberSummary = await apiRequest('/api/v1/billing/summary', {
    cookie: memberUser.cookie,
    tenantId,
  });
  assert.equal(memberSummary.status, 200);

  const memberCheckout = await apiRequest('/api/v1/billing/checkout', {
    method: 'POST',
    cookie: memberUser.cookie,
    tenantId,
    body: { planCode: 'starter', provider: 'eps' },
  });
  assert.equal(memberCheckout.status, 403);

  // 3. Workspace limit enforcement on Free plan (maxWorkspaces = 1)
  const ws1 = await apiRequest('/api/v1/workspaces', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: { name: 'Free Workspace 1' },
  });
  assert.equal(ws1.status, 201);

  const ws2 = await apiRequest<{
    ok: boolean;
    error: { code: string };
  }>('/api/v1/workspaces', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: { name: 'Free Workspace 2' },
  });
  assert.equal(ws2.status, 402);
  assert.equal(ws2.json.error.code, 'QUOTA_EXCEEDED');

  // 4. Atomic Concurrency & Quota Race Test (prefill 9/10, fire 5 parallel reservations -> 1 wins, 4 fail)
  await ensureTenantBillingState(tenantId);
  const periodKey = getCurrentPeriodKey();
  await UsageLedger.updateOne(
    { tenantId, periodKey },
    { $set: { postsUsed: 9, postLimit: 10, repliesUsed: 30, replyLimit: 30 } },
  );

  const raceResults = await Promise.allSettled(
    Array.from({ length: 5 }, () => reservePostQuota(tenantId)),
  );
  const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
  const rejected = raceResults.filter((r) => r.status === 'rejected');

  assert.equal(fulfilled.length, 1, 'Exactly 1 concurrent caller may claim the 10th post slot');
  assert.equal(rejected.length, 4, 'Remaining 4 callers must fail with QUOTA_EXCEEDED');
  for (const r of rejected) {
    assert.ok(r.reason instanceof AppError);
    assert.equal(r.reason.statusCode, 402);
    assert.equal(r.reason.code, 'QUOTA_EXCEEDED');
  }

  // HTTP 402 check on /api/v1/content/generate when quota is at 10/10
  const overLimitHttp = await apiRequest<{
    ok: boolean;
    error: { code: string };
  }>('/api/v1/content/generate', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: { postType: 'Text', topic: 'Should hit 402' },
  });
  assert.equal(overLimitHttp.status, 402);
  assert.equal(overLimitHttp.json.error.code, 'QUOTA_EXCEEDED');

  // Reply quota at 30/30 returns { reserved: false } cleanly
  const replyAttempt = await reserveReplyQuota(tenantId);
  assert.equal(replyAttempt.reserved, false);

  // 5. EPS (BDT) Checkout + Simultaneous Callback + IPN Idempotency
  process.env.EPS_BASE_URL = 'https://sandboxpgapi.eps.mock';
  process.env.EPS_USERNAME = 'eps-user';
  process.env.EPS_PASSWORD = 'eps-pass';
  process.env.EPS_HASH_KEY = 'eps-secret-hash-key';
  process.env.EPS_MERCHANT_ID = 'merch-1';
  process.env.EPS_STORE_ID = 'store-1';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.startsWith('https://sandboxpgapi.eps.mock')) {
      if (urlStr.includes('/v1/Auth/GetToken')) {
        return new Response(JSON.stringify({ token: 'eps-mock-jwt' }), { status: 200 });
      }
      if (urlStr.includes('/v1/EPSEngine/InitializeEPS')) {
        return new Response(
          JSON.stringify({
            RedirectURL: 'https://sandboxpgapi.eps.mock/pay/123',
            TransactionId: `EPS_TX_${runTag}`,
          }),
          { status: 200 },
        );
      }
      if (urlStr.includes('/v1/EPSEngine/CheckMerchantTransactionStatus')) {
        return new Response(
          JSON.stringify({
            Status: 'Success',
            EpsTransactionId: `EPS_VERIFIED_${runTag}`,
            TotalAmount: 1490,
          }),
          { status: 200 },
        );
      }
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const epsCheckout = await apiRequest<{
    ok: boolean;
    data: { checkoutUrl: string; merchantTransactionId: string; amount: number };
  }>('/api/v1/billing/checkout', {
    method: 'POST',
    cookie: adminUser.cookie,
    tenantId,
    body: { planCode: 'starter', provider: 'eps', currency: 'BDT' },
  });
  assert.equal(epsCheckout.status, 201);
  assert.equal(epsCheckout.json.data.amount, 1490);
  const epsTxId = epsCheckout.json.data.merchantTransactionId;

  // Replay concurrent EPS callback + IPN + manual verify
  const [ipn1, ipn2, manualVerify] = await Promise.all([
    apiRequest<{ ok: boolean; data: { verified: boolean } }>(
      '/api/v1/billing/eps/ipn',
      {
        method: 'POST',
        body: { merchantTransactionId: epsTxId },
      },
    ),
    apiRequest<{ ok: boolean; data: { verified: boolean } }>(
      '/api/v1/billing/eps/ipn',
      {
        method: 'POST',
        body: { merchantTransactionId: epsTxId },
      },
    ),
    apiRequest<{ ok: boolean; data: { verified: boolean } }>(
      '/api/v1/billing/eps/verify',
      {
        method: 'POST',
        cookie: adminUser.cookie,
        tenantId,
        body: { merchantTransactionId: epsTxId },
      },
    ),
  ]);

  assert.equal(ipn1.status, 200);
  assert.equal(ipn2.status, 200);
  assert.equal(manualVerify.status, 200);
  assert.equal(ipn1.json.data.verified, true);

  const subAfterEps = await Subscription.findOne({ tenantId });
  assert.equal(subAfterEps?.planCode, 'starter');
  assert.equal(subAfterEps?.status, 'active');
  assert.equal(subAfterEps?.provider, 'eps');

  const ledgerAfterEps = await UsageLedger.findOne({ tenantId, periodKey });
  assert.equal(ledgerAfterEps?.postLimit, 60);
  assert.equal(ledgerAfterEps?.replyLimit, 300);

  // Amount mismatch guard
  const mismatchTx = await PaymentTransaction.create({
    tenantId,
    provider: 'eps',
    merchantTransactionId: `MISMATCH_${runTag}`,
    planCode: 'growth',
    amount: 3990,
    currency: 'BDT',
    status: 'initiated',
  });
  await assert.rejects(
    () =>
      creditVerifiedPayment({
        merchantTransactionId: mismatchTx.merchantTransactionId,
        provider: 'eps',
        providerTransactionId: `BAD_${runTag}`,
        paidAmount: 100,
        paidCurrency: 'BDT',
        rawMeta: {},
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 400,
  );

  // 6. Stripe Webhook Signature Rejection + Signed Idempotent Upgrade
  process.env.STRIPE_SECRET_KEY = 'sk_test_slice3_mock_key';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_slice3_mock_secret';

  const stripeTxId = `STRIPE_TX_${runTag}`;
  await PaymentTransaction.create({
    tenantId,
    provider: 'stripe',
    merchantTransactionId: stripeTxId,
    planCode: 'growth',
    amount: 39,
    currency: 'USD',
    status: 'initiated',
  });

  const stripeEventPayload = JSON.stringify({
    id: `evt_${runTag}`,
    object: 'event',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: `cs_test_${runTag}`,
        object: 'checkout.session',
        payment_status: 'paid',
        amount_total: 3900,
        customer: `cus_${runTag}`,
        subscription: `sub_${runTag}`,
        metadata: {
          tenantId,
          merchantTransactionId: stripeTxId,
          planCode: 'growth',
        },
      },
    },
  });

  // Tampered Stripe-Signature -> 401
  const badStripeSig = await apiRequest('/api/v1/billing/stripe/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': 't=12345,v1=deadbeef' },
    rawBody: stripeEventPayload,
  });
  assert.equal(badStripeSig.status, 401);

  // Valid Stripe-Signature generated via official Stripe SDK helper -> replay twice
  const validStripeSig = Stripe.webhooks.generateTestHeaderString({
    payload: stripeEventPayload,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  });

  const [stripe1, stripe2] = await Promise.all([
    apiRequest('/api/v1/billing/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': validStripeSig },
      rawBody: stripeEventPayload,
    }),
    apiRequest('/api/v1/billing/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': validStripeSig },
      rawBody: stripeEventPayload,
    }),
  ]);
  assert.equal(stripe1.status, 200);
  assert.equal(stripe2.status, 200);

  const subAfterStripe = await Subscription.findOne({ tenantId });
  assert.equal(subAfterStripe?.planCode, 'growth');
  assert.equal(subAfterStripe?.provider, 'stripe');
  assert.equal(subAfterStripe?.stripeCustomerId, `cus_${runTag}`);

  const ledgerAfterStripe = await UsageLedger.findOne({ tenantId, periodKey });
  assert.equal(ledgerAfterStripe?.postLimit, 250);
  assert.equal(ledgerAfterStripe?.replyLimit, 1500);

  // 7. Rate limiter sanity check
  const rlKey = `rl:test:${runTag}`;
  const r1 = await consumeRateLimit(rlKey, 2, 60);
  const r2 = await consumeRateLimit(rlKey, 2, 60);
  const r3 = await consumeRateLimit(rlKey, 2, 60);
  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, false);

  // 8. Only SUPER_ADMIN-owned tenants bypass free quotas cleanly; PLATFORM_OPERATOR remains limited
  const operatorUser = await signUpTestUser('platform-op');
  const superAdminUser = await signUpTestUser('super-admin');

  const usersCol = getDb().collection('user');
  const setRole = async (uid: string, platformRole: string) => {
    const conds: Array<Record<string, unknown>> = [{ id: uid }];
    if (ObjectId.isValid(uid)) conds.push({ _id: new ObjectId(uid) });
    await usersCol.updateOne({ $or: conds }, { $set: { platformRole } });
  };
  await setRole(operatorUser.id, 'PLATFORM_OPERATOR');
  await setRole(superAdminUser.id, 'SUPER_ADMIN');

  const opMe = await apiRequest<{ ok: boolean; data: { tenants: Array<{ id: string }> } }>(
    '/api/v1/me',
    { cookie: operatorUser.cookie },
  );
  const opTenantId = opMe.json.data.tenants[0].id;
  createdTenantIds.push(opTenantId);

  const saMe = await apiRequest<{ ok: boolean; data: { tenants: Array<{ id: string }> } }>(
    '/api/v1/me',
    { cookie: superAdminUser.cookie },
  );
  const saTenantId = saMe.json.data.tenants[0].id;
  createdTenantIds.push(saTenantId);

  // PLATFORM_OPERATOR on Free plan must still be blocked on unsupported platform & >10 posts
  await assert.rejects(
    () => assertChannelQuotaAvailable(opTenantId, 'tiktok'),
    (err: unknown) => err instanceof AppError && err.code === 'QUOTA_EXCEEDED',
  );
  await ensureTenantBillingState(opTenantId);
  await UsageLedger.updateOne(
    { tenantId: opTenantId, periodKey },
    { $set: { postsUsed: 10, postLimit: 10 } },
  );
  await assert.rejects(
    () => reservePostQuota(opTenantId),
    (err: unknown) => err instanceof AppError && err.code === 'QUOTA_EXCEEDED',
  );

  // SUPER_ADMIN gets unlimited posts, replies, workspaces, channels, and all 6 platforms
  const saState = await ensureTenantBillingState(saTenantId);
  assert.equal(saState.plan.monthlyPostLimit, SUPER_ADMIN_UNLIMITED_LIMIT);
  assert.equal(saState.plan.maxChannels, SUPER_ADMIN_UNLIMITED_LIMIT);
  assert.ok(saState.plan.allowedPlatforms.includes('tiktok'));

  await assertWorkspaceQuotaAvailable(saTenantId);
  await assertChannelQuotaAvailable(saTenantId, 'tiktok');
  await assertChannelQuotaAvailable(saTenantId, 'linkedin');

  // Even when DB ledger started with postsUsed=10 / repliesUsed=30, SUPER_ADMIN keeps reserving
  await UsageLedger.updateOne(
    { tenantId: saTenantId, periodKey },
    { $set: { postsUsed: 10, repliesUsed: 30 } },
  );
  const post11 = await reservePostQuota(saTenantId);
  const post12 = await reservePostQuota(saTenantId);
  assert.equal(post11.postsUsed, 11);
  assert.equal(post12.postsUsed, 12);

  const reply31 = await reserveReplyQuota(saTenantId);
  assert.equal(reply31.reserved, true);
  assert.equal(reply31.ledger.repliesUsed, 31);
});

test('Slice 3: Paid one-time Credit Top-Up Packs credit atomically via EPS & Stripe and survive plan upgrades', async () => {
  const buyer = await signUpTestUser('topup-buyer');
  const meRes = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: buyer.cookie });
  assert.equal(meRes.status, 200);
  const tenantId = meRes.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  // 1. Public plans endpoint exposes topupPacks alongside subscription plans
  const plansRes = await apiRequest<{
    ok: boolean;
    data: {
      plans: Array<{ code: string }>;
      topupPacks: Array<{
        code: string;
        postCredits: number;
        replyCredits: number;
        priceBdt: number;
        priceUsd: number;
      }>;
    };
  }>('/api/v1/billing/plans');
  assert.equal(plansRes.status, 200);
  const pack50 = plansRes.json.data.topupPacks.find((p) => p.code === 'topup_50');
  assert.ok(pack50);
  assert.equal(pack50.postCredits, 50);
  assert.equal(pack50.replyCredits, 150);

  // 2. Initiate EPS top-up checkout (mock EPS endpoints)
  process.env.EPS_BASE_URL = 'https://mock-eps.local/api';
  process.env.EPS_USERNAME = 'eps_user';
  process.env.EPS_PASSWORD = 'eps_password';
  process.env.EPS_HASH_KEY = 'eps_test_hash_key_secret';
  process.env.EPS_MERCHANT_ID = 'MERCHANT_TOPUP';
  process.env.EPS_STORE_ID = 'STORE_TOPUP';

  globalThis.fetch = (async (url: string | URL) => {
    const target = String(url);
    if (target.includes('/GetToken')) {
      return new Response(JSON.stringify({ token: 'eps-mock-jwt' }), { status: 200 });
    }
    if (target.includes('/InitializeEPS')) {
      return new Response(
        JSON.stringify({
          TransactionId: 'EPS_TOPUP_INIT_1',
          RedirectURL: 'https://eps.mock/pay/topup',
        }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const checkoutRes = await apiRequest<{
    ok: boolean;
    data: { checkoutUrl: string; merchantTransactionId: string; amount: number; currency: string };
  }>('/api/v1/billing/checkout', {
    method: 'POST',
    cookie: buyer.cookie,
    tenantId,
    body: {
      purchaseType: 'topup',
      packCode: 'topup_50',
      provider: 'eps',
    },
  });
  globalThis.fetch = originalFetch;
  assert.equal(checkoutRes.status, 201, checkoutRes.rawText);
  assert.equal(checkoutRes.json.data.amount, pack50.priceBdt);
  assert.equal(checkoutRes.json.data.currency, 'BDT');

  const topupTxId = checkoutRes.json.data.merchantTransactionId;

  // 3. Idempotent payment crediting adds +50 posts & +150 replies without altering free subscription plan
  const firstCredit = await creditVerifiedPayment({
    merchantTransactionId: topupTxId,
    provider: 'eps',
    providerTransactionId: 'EPS_TOPUP_OK_1',
    paidAmount: pack50.priceBdt,
    paidCurrency: 'BDT',
    rawMeta: { test: true },
  });
  assert.equal(firstCredit.alreadyCredited, false);

  const dupCredit = await creditVerifiedPayment({
    merchantTransactionId: topupTxId,
    provider: 'eps',
    providerTransactionId: 'EPS_TOPUP_OK_1',
    paidAmount: pack50.priceBdt,
    paidCurrency: 'BDT',
    rawMeta: { test: true },
  });
  assert.equal(dupCredit.alreadyCredited, true);

  const sumAfterTopup = await apiRequest<{
    ok: boolean;
    data: {
      subscription: { planCode: string; status: string };
      usage: {
        postLimit: number;
        replyLimit: number;
        bonusPostCredits: number;
        bonusReplyCredits: number;
      };
    };
  }>('/api/v1/billing/summary', { cookie: buyer.cookie, tenantId });
  assert.equal(sumAfterTopup.status, 200);
  assert.equal(sumAfterTopup.json.data.subscription.planCode, 'free');
  assert.equal(sumAfterTopup.json.data.usage.postLimit, 10 + 50);
  assert.equal(sumAfterTopup.json.data.usage.replyLimit, 30 + 150);
  assert.equal(sumAfterTopup.json.data.usage.bonusPostCredits, 50);
  assert.equal(sumAfterTopup.json.data.usage.bonusReplyCredits, 150);

  // 4. Upgrading to Starter plan afterwards preserves the +50 / +150 bonus credits
  const upgradeTx = await PaymentTransaction.create({
    tenantId,
    provider: 'stripe',
    purchaseType: 'subscription',
    merchantTransactionId: `UPG_${runTag}`,
    providerTransactionId: '',
    planCode: 'starter',
    amount: 15,
    currency: 'USD',
    status: 'initiated',
  });
  await creditVerifiedPayment({
    merchantTransactionId: upgradeTx.merchantTransactionId,
    provider: 'stripe',
    providerTransactionId: `cs_upg_${runTag}`,
    paidAmount: 15,
    paidCurrency: 'USD',
    rawMeta: { test: true },
  });

  const sumAfterUpgrade = await apiRequest<{
    ok: boolean;
    data: {
      subscription: { planCode: string; status: string };
      usage: { postLimit: number; replyLimit: number; bonusPostCredits: number };
    };
  }>('/api/v1/billing/summary', { cookie: buyer.cookie, tenantId });
  assert.equal(sumAfterUpgrade.status, 200);
  assert.equal(sumAfterUpgrade.json.data.subscription.planCode, 'starter');
  assert.equal(sumAfterUpgrade.json.data.usage.postLimit, 60 + 50);
  assert.equal(sumAfterUpgrade.json.data.usage.replyLimit, 300 + 150);
  assert.equal(sumAfterUpgrade.json.data.usage.bonusPostCredits, 50);
});
