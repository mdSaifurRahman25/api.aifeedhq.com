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
  Affiliate,
  Commission,
  Coupon,
  CouponRedemption,
  Withdrawal,
} from '../modules/affiliates/affiliate.model.js';
import { requestAffiliateWithdrawal } from '../modules/affiliates/affiliate.service.js';
import { recordCouponRedemptionIfNeeded } from '../modules/affiliates/coupon.service.js';
import {
  CreditTransaction,
  CreditWallet,
  Subscription,
  UsageLedger,
} from '../modules/billing/billing.model.js';
import {
  debitTenantCredits,
  grantPoolCredits,
  refundTenantCredits,
} from '../modules/billing/credit.service.js';
import { isSuperAdminTenant } from '../modules/billing/quota.service.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `sec2-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

let server: http.Server;
let baseUrl = '';

async function apiReq<T = Record<string, unknown>>(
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
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${reqPath}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const rawText = await res.text();
  let json = {} as T;
  try {
    json = (rawText ? JSON.parse(rawText) : {}) as T;
  } catch {
    // ignore
  }
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return { status: res.status, json, rawText, setCookies };
}

function cookieFromSetCookies(setCookies: string[]): string {
  return setCookies
    .map((line) => line.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ');
}

async function setPlatformRole(userId: string, role: 'USER' | 'PLATFORM_OPERATOR' | 'SUPER_ADMIN') {
  const db = getDb();
  const objIds = ObjectId.isValid(userId) ? [new ObjectId(userId)] : [];
  await db.collection('user').updateOne(
    { $or: [{ id: userId }, { _id: { $in: objIds } }] },
    { $set: { platformRole: role } },
  );
}

before(async () => {
  await connectToMongoDB();
  const app = createApp();
  server = app.listen(0);
  await new Promise<void>((resolve) => {
    server.once('listening', resolve);
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const uniqueTenants = Array.from(new Set(createdTenantIds.filter(Boolean)));
  await Coupon.deleteMany({ code: { $regex: `^${runTag.toUpperCase()}` } });
  if (createdUserIds.length > 0) {
    await Affiliate.deleteMany({ userId: { $in: createdUserIds } });
    await Commission.deleteMany({ affiliateUserId: { $in: createdUserIds } });
    await Withdrawal.deleteMany({ affiliateUserId: { $in: createdUserIds } });
  }
  if (uniqueTenants.length > 0) {
    await Promise.all([
      CouponRedemption.deleteMany({ tenantId: { $in: uniqueTenants } }),
      CreditTransaction.deleteMany({ tenantId: { $in: uniqueTenants } }),
      CreditWallet.deleteMany({ tenantId: { $in: uniqueTenants } }),
      UsageLedger.deleteMany({ tenantId: { $in: uniqueTenants } }),
      Subscription.deleteMany({ tenantId: { $in: uniqueTenants } }),
      WorkspaceConfig.deleteMany({ tenantId: { $in: uniqueTenants } }),
      TenantMember.deleteMany({ tenantId: { $in: uniqueTenants } }),
      Tenant.deleteMany({
        _id: {
          $in: uniqueTenants
            .filter((id) => ObjectId.isValid(id))
            .map((id) => new ObjectId(id)),
        },
      }),
    ]);
  }
  if (createdUserIds.length > 0) {
    const db = getDb();
    const objIds = createdUserIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
    await Promise.all([
      db.collection('user').deleteMany({
        $or: [{ id: { $in: createdUserIds } }, { _id: { $in: objIds } }],
      }),
      db.collection('session').deleteMany({ userId: { $in: createdUserIds } }),
      db.collection('account').deleteMany({ userId: { $in: createdUserIds } }),
    ]);
  }
  await closeRedis();
  await closeMongoDB();
});

test('Phase 2 Hardening: /posts credit gating, atomic credits/refunds/coupons/withdrawals, moderator caps, and invalid ObjectId guards', async () => {
  const userRes = await apiReq<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: { name: 'Client Zero', email: `${runTag}-u@example.com`, password: 'Password#1234' },
  });
  assert.equal(userRes.status, 200);
  const userId = userRes.json.user!.id;
  createdUserIds.push(userId);
  const userCookie = cookieFromSetCookies(userRes.setCookies);
  const userMe = await apiReq<{ data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
    cookie: userCookie,
  });
  const tenantId = userMe.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  const wsRes = await apiReq<{ data: { workspace: { id: string } } }>('/api/v1/workspaces', {
    method: 'POST',
    cookie: userCookie,
    tenantId,
    body: { name: 'Zero WS', aiBrainText: 'Helpful finance brain' },
  });
  const wsId = wsRes.json.data.workspace.id;

  // 1. 0-credit user cannot bypass credits via /posts/generate-preview (Image), /posts/reel/render-motion-preview, or /content/generate (Image)
  const imgPrev = await apiReq('/api/v1/posts/generate-preview', {
    method: 'POST',
    cookie: userCookie,
    tenantId,
    body: { workspaceId: wsId, postType: 'Image', topic: 'Bypass test' },
  });
  assert.equal(imgPrev.status, 402);

  const reelRender = await apiReq('/api/v1/posts/reel/render-motion-preview', {
    method: 'POST',
    cookie: userCookie,
    tenantId,
    body: {
      workspaceId: wsId,
      voiceoverScript: 'Save 10% today.',
      scenes: [{ headline: 'Tip 1', narration: 'Save 10% today.', durationSec: 4 }],
    },
  });
  assert.equal(reelRender.status, 402);

  const contentImg = await apiReq('/api/v1/content/generate', {
    method: 'POST',
    cookie: userCookie,
    tenantId,
    body: { workspaceId: wsId, postType: 'Image', topic: 'Legacy bypass' },
  });
  assert.equal(contentImg.status, 402);

  // 2. Concurrent grantPoolCredits (distinct vs identical keys) & refundTenantCredits
  await Promise.all([
    grantPoolCredits({
      tenantId,
      userId,
      pool: 'topup',
      type: 'admin_adjust',
      action: 'conc_a',
      amount: 10,
      idempotencyKey: `conc-same-${runTag}`,
      description: 'Same key race',
    }),
    grantPoolCredits({
      tenantId,
      userId,
      pool: 'topup',
      type: 'admin_adjust',
      action: 'conc_a',
      amount: 10,
      idempotencyKey: `conc-same-${runTag}`,
      description: 'Same key race',
    }),
    grantPoolCredits({
      tenantId,
      userId,
      pool: 'topup',
      type: 'admin_adjust',
      action: 'conc_b',
      amount: 15,
      idempotencyKey: `conc-uniq-1-${runTag}`,
      description: 'Unique 1',
    }),
    grantPoolCredits({
      tenantId,
      userId,
      pool: 'topup',
      type: 'admin_adjust',
      action: 'conc_c',
      amount: 20,
      idempotencyKey: `conc-uniq-2-${runTag}`,
      description: 'Unique 2',
    }),
  ]);
  const walletAfterGrant = await CreditWallet.findOne({ tenantId });
  assert.equal(walletAfterGrant?.topupCredits, 45, 'Concurrent grants must equal 10 + 15 + 20 = 45');

  const debitRes = await debitTenantCredits({
    tenantId,
    userId,
    amount: 5,
    action: 'test_debit',
    idempotencyKey: `debit-${runTag}`,
  });
  assert.equal(debitRes.wallet.topupCredits, 40);

  await Promise.all([
    refundTenantCredits({ tenantId, userId, originalIdempotencyKey: `debit-${runTag}` }),
    refundTenantCredits({ tenantId, userId, originalIdempotencyKey: `debit-${runTag}` }),
    refundTenantCredits({ tenantId, userId, originalIdempotencyKey: `debit-${runTag}` }),
  ]);
  const walletAfterRefund = await CreditWallet.findOne({ tenantId });
  assert.equal(walletAfterRefund?.topupCredits, 45, 'Concurrent refunds must only refund once');

  // 3. Concurrent requestAffiliateWithdrawal & coupon maxRedemptions race checks
  const aff = await Affiliate.create({
    userId,
    tenantId,
    referralCode: `AFF${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    commissionPercent: 20,
    status: 'active',
  });
  await Commission.create({
    affiliateId: aff._id.toString(),
    affiliateUserId: userId,
    referredTenantId: tenantId,
    referredUserId: `ref-user-${runTag}`,
    paymentId: `pay-comm-${runTag}`,
    attributionSource: 'referral',
    commissionPercent: 20,
    baseAmountUsd: 100,
    commissionAmountBdt: 7000,
    status: 'approved',
    withdrawalId: '',
  });
  const wdRace = await Promise.allSettled([
    requestAffiliateWithdrawal({ userId, method: 'bkash', details: { bkashNumber: '01700000000' } }),
    requestAffiliateWithdrawal({ userId, method: 'bkash', details: { bkashNumber: '01700000000' } }),
  ]);
  assert.equal(wdRace.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(wdRace.filter((r) => r.status === 'rejected').length, 1);

  const coupon = await Coupon.create({
    code: `${runTag.toUpperCase()}1`,
    discountPercent: 10,
    active: true,
    expiresAt: new Date(Date.now() + 86_400_000),
    maxRedemptions: 1,
    usedCount: 0,
    createdByUserId: userId,
  });
  await Promise.all([
    recordCouponRedemptionIfNeeded({
      couponId: coupon._id.toString(),
      code: coupon.code,
      tenantId,
      userId,
      paymentId: `pay-c1-${runTag}`,
      originalAmount: 100,
      discountAmount: 10,
      finalAmount: 90,
      currency: 'USD',
    }),
    recordCouponRedemptionIfNeeded({
      couponId: coupon._id.toString(),
      code: coupon.code,
      tenantId,
      userId,
      paymentId: `pay-c2-${runTag}`,
      originalAmount: 100,
      discountAmount: 10,
      finalAmount: 90,
      currency: 'USD',
    }),
  ]);
  const reloadedCoupon = await Coupon.findById(coupon._id);
  assert.equal(reloadedCoupon?.usedCount, 1, 'maxRedemptions=1 coupon must never increment past 1');

  // 4. Moderator caps & self-grant prevention + SuperAdmin external member bypass block
  const modRes = await apiReq<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: { name: 'Mod Operator', email: `${runTag}-mod@example.com`, password: 'Password#1234' },
  });
  const modId = modRes.json.user!.id;
  createdUserIds.push(modId);
  const modCookie = cookieFromSetCookies(modRes.setCookies);
  const modMe = await apiReq<{ data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
    cookie: modCookie,
  });
  const modTenantId = modMe.json.data.tenants[0].id;
  createdTenantIds.push(modTenantId);
  await setPlatformRole(modId, 'PLATFORM_OPERATOR');

  const selfGrant = await apiReq('/api/v1/admin/credits/grant', {
    method: 'POST',
    cookie: modCookie,
    body: { tenantId: modTenantId, addPosts: 100 },
  });
  assert.equal(selfGrant.status, 403, 'Moderator cannot grant credits to own org');

  const excessiveGrant = await apiReq('/api/v1/admin/credits/grant', {
    method: 'POST',
    cookie: modCookie,
    body: { tenantId, addPosts: 1000 },
  });
  assert.equal(excessiveGrant.status, 403, 'Moderator cannot grant > 500 posts');

  const saRes = await apiReq<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: { name: 'Super Boss', email: `${runTag}-sa@example.com`, password: 'Password#1234' },
  });
  const saId = saRes.json.user!.id;
  createdUserIds.push(saId);
  const saCookie = cookieFromSetCookies(saRes.setCookies);
  const saMe = await apiReq<{ data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
    cookie: saCookie,
  });
  const saTenantId = saMe.json.data.tenants[0].id;
  createdTenantIds.push(saTenantId);
  await setPlatformRole(saId, 'SUPER_ADMIN');

  assert.equal(await isSuperAdminTenant(saTenantId), true);
  await apiReq(`/api/v1/tenants/${saTenantId}/members`, {
    method: 'POST',
    cookie: saCookie,
    tenantId: saTenantId,
    body: { email: `${runTag}-u@example.com`, role: 'TENANT_MEMBER' },
  });
  assert.equal(
    await isSuperAdminTenant(saTenantId),
    false,
    'Shared Super Admin tenant with external member must not retain unlimited bypass',
  );

  // 5. Invalid ObjectIds return 400 instead of 500 CastError
  const badVaultDel = await apiReq('/api/v1/vault/assets/not-an-object-id', {
    method: 'DELETE',
    cookie: userCookie,
    tenantId,
  });
  assert.equal(badVaultDel.status, 400);

  const badAiGrant = await apiReq('/api/v1/admin/tenants/not-an-object-id/ai-credits/grant', {
    method: 'POST',
    cookie: saCookie,
    body: { amount: 10 },
  });
  assert.equal(badAiGrant.status, 400);
});
