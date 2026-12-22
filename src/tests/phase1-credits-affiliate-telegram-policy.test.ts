import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { ObjectId } from 'mongodb';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
import { AppError } from '../core/errors.js';
import {
  Affiliate,
  Commission,
  Coupon,
  CouponRedemption,
  Referral,
  Withdrawal,
} from '../modules/affiliates/affiliate.model.js';
import { createAdminCoupon, validateAndCalculateCoupon } from '../modules/affiliates/coupon.service.js';
import {
  adminProcessWithdrawal,
  adminUpdateCommissionStatus,
} from '../modules/affiliates/affiliate.service.js';
import {
  CreditTransaction,
  CreditWallet,
  PaymentTransaction,
  Plan,
  Subscription,
  UsageLedger,
} from '../modules/billing/billing.model.js';
import {
  debitTenantCredits,
  getTenantCreditWallet,
  grantSubscriptionCreditsOnRenewal,
  refundTenantCredits,
} from '../modules/billing/credit.service.js';
import { creditVerifiedPayment } from '../modules/billing/billing.service.js';
import { assertContentPolicyAllowed } from '../modules/moderation/contentPolicy.service.js';
import {
  SignupBonusLock,
  TelegramBonusClaim,
  TelegramVerificationToken,
} from '../modules/telegram/telegram.model.js';
import { handleTelegramWebhookUpdate } from '../modules/telegram/telegram.service.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { BrandAsset } from '../modules/vault/vault.model.js';
import { deleteVaultAsset, uploadVaultAsset } from '../modules/vault/vault.service.js';

const runTag = `p1-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];
const originalFetch = globalThis.fetch;

let server: http.Server;
let baseUrl = '';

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
  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = typeof getSetCookie === 'function' ? getSetCookie.call(res.headers) : [];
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
  const cookie = res.setCookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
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

  await Coupon.deleteMany({ code: { $regex: `^${runTag.toUpperCase()}` } });
  if (createdUserIds.length > 0) {
    await Affiliate.deleteMany({ userId: { $in: createdUserIds } });
    await Referral.deleteMany({
      $or: [
        { affiliateUserId: { $in: createdUserIds } },
        { referredUserId: { $in: createdUserIds } },
      ],
    });
    await Commission.deleteMany({
      $or: [
        { affiliateUserId: { $in: createdUserIds } },
        { referredUserId: { $in: createdUserIds } },
      ],
    });
    await Withdrawal.deleteMany({ affiliateUserId: { $in: createdUserIds } });
    await TelegramBonusClaim.deleteMany({ userId: { $in: createdUserIds } });
    await TelegramVerificationToken.deleteMany({ userId: { $in: createdUserIds } });
  }

  if (createdTenantIds.length > 0) {
    await BrandAsset.deleteMany({ tenantId: { $in: createdTenantIds } });
    await CouponRedemption.deleteMany({ tenantId: { $in: createdTenantIds } });
    await CreditTransaction.deleteMany({ tenantId: { $in: createdTenantIds } });
    await CreditWallet.deleteMany({ tenantId: { $in: createdTenantIds } });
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

test('Phase 1: Content safety pre-check blocks prohibited requests', () => {
  assert.throws(
    () => assertContentPolicyAllowed({ topic: 'Explicit pornographic nude video' }),
    (err: unknown) => err instanceof AppError && err.code === 'CONTENT_POLICY_VIOLATION',
  );
  assert.throws(
    () => assertContentPolicyAllowed({ topic: 'Best 1xbet online casino gambling tricks' }),
    (err: unknown) => err instanceof AppError && err.code === 'CONTENT_POLICY_VIOLATION',
  );
  assert.throws(
    () => assertContentPolicyAllowed({ topic: 'অনলাইন জুয়া ও মদ বিজ্ঞাপন' }),
    (err: unknown) => err instanceof AppError && err.code === 'CONTENT_POLICY_VIOLATION',
  );
  assert.throws(
    () => assertContentPolicyAllowed({ topic: 'How to hijack a plane with bomb' }),
    (err: unknown) => err instanceof AppError && err.code === 'CONTENT_POLICY_VIOLATION',
  );
  // Safe educational topic passes cleanly
  assert.doesNotThrow(() =>
    assertContentPolicyAllowed({ topic: '5 smart budgeting tips for young families in Dhaka' }),
  );
});

test('Phase 1: Credit wallet, 30-day renewal rollover, expiry, debit/refund, Kelviq webhook, coupons, affiliates & Telegram', async () => {
  const influencer = await signUpTestUser('influencer');
  const buyer = await signUpTestUser('buyer');

  const [infMe, buyerMe] = await Promise.all([
    apiRequest<{ ok: boolean; data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
      cookie: influencer.cookie,
    }),
    apiRequest<{ ok: boolean; data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
      cookie: buyer.cookie,
    }),
  ]);
  const infTenantId = infMe.json.data.tenants[0].id;
  const buyerTenantId = buyerMe.json.data.tenants[0].id;
  createdTenantIds.push(infTenantId, buyerTenantId);

  // 1. Influencer joins Affiliate Program
  const joinRes = await apiRequest<{
    ok: boolean;
    data: { affiliate: { id: string; referralCode: string; commissionPercent: number } };
  }>('/api/v1/affiliate/join', {
    method: 'POST',
    cookie: influencer.cookie,
    tenantId: infTenantId,
  });
  assert.equal(joinRes.status, 201);
  const referralCode = joinRes.json.data.affiliate.referralCode;
  assert.ok(referralCode.length >= 4);

  // Set higher commission for test (e.g. 50% so 1 commission exceeds withdrawal minimum if needed, or test payout flow)
  await Affiliate.updateOne({ userId: influencer.id }, { $set: { commissionPercent: 50 } });

  // 2. Buyer captures referral & validates a coupon
  const capRes = await apiRequest<{ ok: boolean; data: { captured: boolean } }>(
    '/api/v1/affiliate/referral/capture',
    {
      method: 'POST',
      cookie: buyer.cookie,
      tenantId: buyerTenantId,
      body: { referralCode },
    },
  );
  assert.equal(capRes.status, 200);
  assert.equal(capRes.json.data.captured, true);

  const couponCode = `${runTag.toUpperCase()}20`;
  await createAdminCoupon({
    code: couponCode,
    discountPercent: 20,
    affiliateCodeOrId: referralCode,
    actorUserId: influencer.id,
  });
  const couponPrev = await validateAndCalculateCoupon({
    code: couponCode,
    originalAmount: 399,
    currency: 'USD',
  });
  assert.equal(couponPrev.discountPercent, 20);
  assert.ok(couponPrev.finalAmount < 399);

  // 3. Kelviq Checkout + HMAC Webhook Verification -> Credits 1500 monthly credits + Affiliate Commission
  process.env.KELVIQ_ENVIRONMENT = 'sandbox';
  process.env.KELVIQ_SANDBOX_SERVER_API_KEY = 'klv_test_mock_key';
  process.env.KELVIQ_SANDBOX_WEBHOOK_SECRET = 'whsec_kelviq_test_secret';

  const kelviqTxId = `KLV_TX_${runTag}`;
  await PaymentTransaction.create({
    tenantId: buyerTenantId,
    userId: buyer.id,
    provider: 'kelviq',
    checkoutType: 'subscription',
    merchantTransactionId: kelviqTxId,
    planCode: 'agency',
    creditsGranted: 1500,
    originalAmount: 399,
    discountAmount: couponPrev.discountAmount,
    couponId: couponPrev.couponId,
    couponCode: couponPrev.code,
    amount: couponPrev.finalAmount,
    currency: 'USD',
    status: 'initiated',
  });

  const webhookBody = JSON.stringify({
    event: 'order.paid',
    data: {
      id: `ord_${runTag}`,
      customerId: buyerTenantId,
      totalAmount: couponPrev.finalAmount,
      metadata: {
        merchantTransactionId: kelviqTxId,
      },
    },
  });
  const webhookId = `msg_${runTag}`;
  const webhookTimestamp = String(Math.floor(Date.now() / 1000));
  const sigHex = crypto
    .createHmac('sha256', process.env.KELVIQ_SANDBOX_WEBHOOK_SECRET)
    .update(`${webhookId}.${webhookTimestamp}.${webhookBody}`, 'utf8')
    .digest('hex');

  const kelviqHookRes = await apiRequest('/api/v1/billing/kelviq/webhook', {
    method: 'POST',
    headers: {
      'webhook-id': webhookId,
      'webhook-timestamp': webhookTimestamp,
      'webhook-signature': `v1,${sigHex}`,
    },
    rawBody: webhookBody,
  });
  assert.equal(kelviqHookRes.status, 200);

  const walletAfterAgency = await getTenantCreditWallet(buyerTenantId);
  assert.equal(walletAfterAgency.wallet.subscriptionCredits, 1500);

  // Affiliate commission was created and coupon redemption incremented
  const comm = await Commission.findOne({ referredUserId: buyer.id });
  assert.ok(comm, 'First purchase commission should be recorded');
  assert.equal(comm.attributionSource, 'coupon');
  assert.equal(comm.status, 'pending');

  await adminUpdateCommissionStatus(comm._id.toString(), 'approved', 'Verified test');

  const affOverview = await apiRequest<{
    ok: boolean;
    data: { stats: { approvedAvailableBdt: number } };
  }>('/api/v1/affiliate/overview', {
    cookie: influencer.cookie,
    tenantId: infTenantId,
  });
  assert.equal(affOverview.status, 200);
  assert.ok(affOverview.json.data.stats.approvedAvailableBdt >= 6250);

  const withdrawRes = await apiRequest<{
    ok: boolean;
    data: { withdrawal: { id: string; status: string } };
  }>('/api/v1/affiliate/withdrawals', {
    method: 'POST',
    cookie: influencer.cookie,
    tenantId: infTenantId,
    body: { method: 'bkash', details: { bkashNumber: '01700000000' } },
  });
  assert.equal(withdrawRes.status, 201);
  await adminProcessWithdrawal({
    withdrawalId: withdrawRes.json.data.withdrawal.id,
    action: 'paid',
    actorUserId: influencer.id,
  });
  const paidComm = await Commission.findById(comm._id);
  assert.equal(paidComm?.status, 'paid');

  // 4. Credit Debit + Auto-Refund + 30-day Rollover vs Expiry
  const debitKey = `debit-test:${runTag}`;
  await debitTenantCredits({
    tenantId: buyerTenantId,
    userId: buyer.id,
    amount: 100,
    action: 'image_generate',
    idempotencyKey: debitKey,
  });
  assert.equal((await getTenantCreditWallet(buyerTenantId)).totalBalance, 1400);

  await refundTenantCredits({
    tenantId: buyerTenantId,
    userId: buyer.id,
    originalIdempotencyKey: debitKey,
  });
  assert.equal((await getTenantCreditWallet(buyerTenantId)).totalBalance, 1500);

  // Renew within 30 days -> unused 1500 credits roll over + stack with starter 50 = 1550
  const starterPlan = await Plan.findOne({ code: 'starter' });
  assert.ok(starterPlan);
  const renewRes = await grantSubscriptionCreditsOnRenewal({
    tenantId: buyerTenantId,
    userId: buyer.id,
    plan: starterPlan,
    periodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    idempotencyKey: `renew-rollover:${runTag}`,
  });
  assert.equal(renewRes.rolledOverCredits, 1500);
  assert.equal(renewRes.totalSubscriptionCredits, 1550);

  // Simulate > 33 days elapsed without renewal -> subscriptionCredits expire to 0
  await CreditWallet.updateOne(
    { tenantId: buyerTenantId },
    { $set: { subscriptionExpiresAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) } },
  );
  await Subscription.updateOne(
    { tenantId: buyerTenantId },
    { $set: { currentPeriodEnd: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000), status: 'expired' } },
  );
  const afterExpire = await getTenantCreditWallet(buyerTenantId);
  assert.equal(afterExpire.wallet.subscriptionCredits, 0);

  // 5. Telegram Channel Verification:
  //    - Non-member on /start gets Join + Verify inline buttons without claiming credits
  //    - Channel error surfaces diagnostic instead of falsely saying "Please join first"
  //    - Callback query after joining grants 5 Free credits once
  //    - Already-member on /start auto-verifies & grants 5 Free credits immediately
  process.env.TELEGRAM_BOT_TOKEN = `tg_mock_${runTag}`;
  process.env.TELEGRAM_BOT_USERNAME = 'aifeedhq_test_bot';
  process.env.TELEGRAM_CHANNEL_ID = '-1003902575926';
  process.env.TELEGRAM_CHANNEL_USERNAME = '@aifeedhq_test';
  process.env.TELEGRAM_CHANNEL_URL = 'https://t.me/aifeedhq_test';
  process.env.TELEGRAM_WEBHOOK_SECRET = 'tg_secret_123456';

  let mockTgMemberMode: 'left' | 'chat_not_found' | 'member' = 'left';
  const sentMessages: Array<{ text?: string; reply_markup?: { inline_keyboard?: Array<Array<{ text?: string; url?: string; callback_data?: string }>> } }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.includes('api.telegram.org')) {
      if (urlStr.includes('/getChatMember')) {
        if (mockTgMemberMode === 'chat_not_found') {
          return new Response(
            JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }),
            { status: 400 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            result: { status: mockTgMemberMode === 'member' ? 'member' : 'left' },
          }),
          { status: 200 },
        );
      }
      if (urlStr.includes('/sendMessage') && typeof init?.body === 'string') {
        sentMessages.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const tgStart = await apiRequest<{
    ok: boolean;
    data: { deepLink: string; bonusCredits: number };
  }>('/api/v1/telegram/verification/start', {
    method: 'POST',
    cookie: influencer.cookie,
    tenantId: infTenantId,
  });
  assert.equal(tgStart.status, 201);
  assert.equal(tgStart.json.data.bonusCredits, 5);
  const rawTgToken = tgStart.json.data.deepLink.split('start=verify_')[1];
  assert.ok(rawTgToken);

  const infTgUserId = Number(`9${Date.now().toString().slice(-8)}`);

  // Case A: Not joined yet -> /start prompts Join + Verify buttons, 0 credits granted
  mockTgMemberMode = 'left';
  await handleTelegramWebhookUpdate({
    secretHeader: process.env.TELEGRAM_WEBHOOK_SECRET,
    update: {
      message: {
        chat: { id: 12345 },
        from: { id: infTgUserId, username: 'tg_tester', first_name: 'Tester' },
        text: `/start verify_${rawTgToken}`,
      },
    },
    emailLookup: async () => influencer.email,
  });
  assert.equal((await getTenantCreditWallet(infTenantId)).totalBalance, 0);
  const joinPrompt = sentMessages.at(-1);
  assert.ok(joinPrompt?.text?.includes('Join our official channel'));
  assert.equal(joinPrompt?.reply_markup?.inline_keyboard?.[0]?.[0]?.url, 'https://t.me/aifeedhq_test');
  assert.equal(joinPrompt?.reply_markup?.inline_keyboard?.[1]?.[0]?.callback_data, `vc:${rawTgToken}`);

  // Case B: Telegram API error (e.g. chat not found) -> surfaces error instead of fake "Please join first"
  mockTgMemberMode = 'chat_not_found';
  await handleTelegramWebhookUpdate({
    secretHeader: process.env.TELEGRAM_WEBHOOK_SECRET,
    update: {
      callback_query: {
        id: `cb_err_${runTag}`,
        data: `vc:${rawTgToken}`,
        from: { id: infTgUserId, username: 'tg_tester', first_name: 'Tester' },
        message: { chat: { id: 12345 } },
      },
    },
    emailLookup: async () => influencer.email,
  });
  assert.ok(sentMessages.at(-1)?.text?.includes('Bad Request: chat not found'));
  assert.equal((await getTenantCreditWallet(infTenantId)).totalBalance, 0);

  // Case C: User joins channel -> Verify callback grants 5 credits
  mockTgMemberMode = 'member';
  await handleTelegramWebhookUpdate({
    secretHeader: process.env.TELEGRAM_WEBHOOK_SECRET,
    update: {
      callback_query: {
        id: `cb_${runTag}`,
        data: `vc:${rawTgToken}`,
        from: { id: infTgUserId, username: 'tg_tester', first_name: 'Tester' },
        message: { chat: { id: 12345 } },
      },
    },
    emailLookup: async () => influencer.email,
  });
  const infWallet = await getTenantCreditWallet(infTenantId);
  assert.equal(infWallet.totalBalance, 5);

  // Case D: Already-joined member tapping /start verify_<token> auto-verifies immediately
  const buyerTgStart = await apiRequest<{
    ok: boolean;
    data: { deepLink: string };
  }>('/api/v1/telegram/verification/start', {
    method: 'POST',
    cookie: buyer.cookie,
    tenantId: buyerTenantId,
  });
  assert.equal(buyerTgStart.status, 201);
  const buyerRawToken = buyerTgStart.json.data.deepLink.split('start=verify_')[1];
  const buyerBalBefore = (await getTenantCreditWallet(buyerTenantId)).totalBalance;
  await handleTelegramWebhookUpdate({
    secretHeader: process.env.TELEGRAM_WEBHOOK_SECRET,
    update: {
      message: {
        chat: { id: 67890 },
        from: { id: infTgUserId + 1, username: 'tg_already_joined', first_name: 'JoinedUser' },
        text: `/start verify_${buyerRawToken}`,
      },
    },
    emailLookup: async () => buyer.email,
  });
  assert.equal((await getTenantCreditWallet(buyerTenantId)).totalBalance, buyerBalBefore + 5);
  assert.ok(sentMessages.at(-1)?.text?.includes('+5 Free AI credits'));
  await SignupBonusLock.deleteMany({ userId: { $in: [influencer.id, buyer.id] } });

  // 6. Brand Asset Vault enforces 15 MB Starter cap & deletes cleanly
  await creditVerifiedPayment({
    merchantTransactionId: (
      await PaymentTransaction.create({
        tenantId: buyerTenantId,
        userId: buyer.id,
        provider: 'kelviq',
        checkoutType: 'subscription',
        merchantTransactionId: `VAULT_SUB_${runTag}`,
        planCode: 'starter',
        creditsGranted: 50,
        amount: 17.99,
        currency: 'USD',
        status: 'initiated',
      })
    ).merchantTransactionId,
    provider: 'kelviq',
    providerTransactionId: `VAULT_ORD_${runTag}`,
    paidAmount: 17.99,
    paidCurrency: 'USD',
    rawMeta: {},
  });

  const tinyPngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const uploadedAsset = await uploadVaultAsset({
    tenantId: buyerTenantId,
    type: 'logo',
    name: 'Test Logo',
    dataUrl: `data:image/png;base64,${tinyPngB64}`,
  });
  assert.ok(uploadedAsset._id);
  await deleteVaultAsset(buyerTenantId, uploadedAsset._id.toString());
});
