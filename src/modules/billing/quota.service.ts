import { consumeRateLimit } from '../../config/redis.js';
import { AppError } from '../../core/errors.js';
import { findPlatformUserById } from '../../core/userLookup.js';
import { SocialPlatform } from '../../channels/types.js';
import { SocialChannel } from '../channels/channels.model.js';
import { Tenant, TenantMember } from '../tenants/tenants.model.js';
import { WorkspaceConfig } from '../workspaces/workspaces.model.js';
import {
  IPlan,
  ISubscription,
  IUsageLedger,
  Plan,
  PlanCode,
  Subscription,
  UsageLedger,
} from './billing.model.js';

export interface DefaultPlanSeed {
  code: PlanCode;
  name: string;
  description: string;
  priceBdt: number;
  priceUsd: number;
  monthlyCredits: number;
  vaultLimitMb: number;
  monthlyPostLimit: number;
  monthlyReplyLimit: number;
  maxWorkspaces: number;
  maxChannels: number;
  allowedPlatforms: string[];
}

export const DEFAULT_PLANS: DefaultPlanSeed[] = [
  {
    code: 'free',
    name: 'Free',
    description: '5 Free AI credits (via Telegram verification), 10 MB trial Brand Vault & 10 posts/month on 1 workspace.',
    priceBdt: 0,
    priceUsd: 0,
    monthlyCredits: 5,
    vaultLimitMb: 10,
    monthlyPostLimit: 10,
    monthlyReplyLimit: 30,
    maxWorkspaces: 1,
    maxChannels: 2,
    allowedPlatforms: ['facebook', 'instagram'],
  },
  {
    code: 'starter',
    name: 'Starter',
    description: '50 monthly AI credits, 250 MB Brand Vault & consistent multi-channel publishing.',
    priceBdt: 2249,
    priceUsd: 17.99,
    monthlyCredits: 50,
    vaultLimitMb: 250,
    monthlyPostLimit: 60,
    monthlyReplyLimit: 300,
    maxWorkspaces: 3,
    maxChannels: 6,
    allowedPlatforms: ['facebook', 'instagram'],
  },
  {
    code: 'growth',
    name: 'Creator / Growth',
    description: '150 monthly AI credits, 1 GB Brand Vault & multi-channel automation.',
    priceBdt: 6249,
    priceUsd: 49.99,
    monthlyCredits: 150,
    vaultLimitMb: 1024,
    monthlyPostLimit: 250,
    monthlyReplyLimit: 1500,
    maxWorkspaces: 10,
    maxChannels: 20,
    allowedPlatforms: ['facebook', 'instagram', 'linkedin', 'x'],
  },
  {
    code: 'professional',
    name: 'Professional',
    description: '400 monthly AI credits, 3 GB Brand Vault & all 6 social channels.',
    priceBdt: 14999,
    priceUsd: 119.99,
    monthlyCredits: 400,
    vaultLimitMb: 3072,
    monthlyPostLimit: 500,
    monthlyReplyLimit: 4000,
    maxWorkspaces: 20,
    maxChannels: 40,
    allowedPlatforms: [
      'facebook',
      'instagram',
      'linkedin',
      'pinterest',
      'x',
      'tiktok',
    ],
  },
  {
    code: 'agency',
    name: 'Agency',
    description: '1,500 monthly AI credits, 10 GB Brand Vault & high-volume agency scale.',
    priceBdt: 49875,
    priceUsd: 399,
    monthlyCredits: 1500,
    vaultLimitMb: 10240,
    monthlyPostLimit: 1000,
    monthlyReplyLimit: 10000,
    maxWorkspaces: 50,
    maxChannels: 100,
    allowedPlatforms: [
      'facebook',
      'instagram',
      'linkedin',
      'pinterest',
      'x',
      'tiktok',
    ],
  },
];

let plansSeeded = false;

/**
 * Ensures the 5 canonical SaaS plans exist and stay synced in MongoDB (idempotent).
 */
export async function ensureDefaultPlans(): Promise<void> {
  if (plansSeeded) {
    const count = await Plan.countDocuments({});
    if (count >= DEFAULT_PLANS.length) return;
  }

  for (const seed of DEFAULT_PLANS) {
    await Plan.findOneAndUpdate(
      { code: seed.code },
      { $set: { ...seed, isActive: true } },
      { upsert: true, returnDocument: 'after' },
    );
  }
  plansSeeded = true;
}

export function getCurrentPeriodKey(date = new Date()): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function getMonthBounds(date = new Date()): { start: Date; end: Date } {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0));
  const end = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, 0, 0),
  );
  return { start, end };
}

const GRACE_PERIOD_MS = 3 * 24 * 60 * 60 * 1000;
export const SUPER_ADMIN_UNLIMITED_LIMIT = 999_999_999;
const ALL_SOCIAL_PLATFORMS = [
  'facebook',
  'instagram',
  'linkedin',
  'pinterest',
  'x',
  'tiktok',
];

/**
 * Grants unlimited quota/platform access strictly to tenants owned by a `SUPER_ADMIN`.
 */
export async function isSuperAdminTenant(tenantId: string): Promise<boolean> {
  if (!tenantId) return false;
  const tenant = await Tenant.findById(tenantId).select('ownerUserId').lean();
  if (!tenant?.ownerUserId) return false;
  const owner = await findPlatformUserById(tenant.ownerUserId);
  if (owner?.platformRole !== 'SUPER_ADMIN') return false;

  // Prevent external invited members from inheriting Super Admin's unlimited bypass.
  const externalMembers = await TenantMember.countDocuments({
    tenantId,
    userId: { $ne: tenant.ownerUserId },
  });
  return externalMembers === 0;
}

/**
 * Ensures a tenant has an active `Subscription` (default `free`) and current-month `UsageLedger`.
 * Also enforces 3-day grace period expiration back to `free` quotas.
 */
export async function ensureTenantBillingState(tenantId: string): Promise<{
  plan: IPlan;
  subscription: ISubscription;
  ledger: IUsageLedger;
}> {
  await ensureDefaultPlans();

  const { start, end } = getMonthBounds();
  let subscription = await Subscription.findOneAndUpdate(
    { tenantId },
    {
      $setOnInsert: {
        tenantId,
        planCode: 'free',
        status: 'free',
        provider: 'none',
        currentPeriodStart: start,
        currentPeriodEnd: end,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  // Grace-period enforcement for expired paid or promo terms
  const nowMs = Date.now();
  if (
    subscription.planCode !== 'free' &&
    subscription.currentPeriodEnd &&
    nowMs > subscription.currentPeriodEnd.getTime() + GRACE_PERIOD_MS &&
    (subscription.status === 'past_due' ||
      subscription.status === 'cancelled' ||
      ((subscription.provider === 'eps' ||
        subscription.provider === 'kelviq' ||
        subscription.provider === 'promo') &&
        subscription.status === 'active'))
  ) {
    subscription.planCode = 'free';
    subscription.status = 'expired';
    await subscription.save();
  }

  const effectivePlanCode: PlanCode =
    subscription.status === 'active' || subscription.status === 'past_due'
      ? subscription.planCode
      : 'free';

  const plan =
    (await Plan.findOne({ code: effectivePlanCode })) ||
    (await Plan.findOne({ code: 'free' }));

  if (!plan) {
    throw new AppError('Billing plans are not initialized', 500, 'INTERNAL_ERROR');
  }

  const periodKey = getCurrentPeriodKey();
  const ledger = await UsageLedger.findOneAndUpdate(
    { tenantId, periodKey },
    {
      $setOnInsert: {
        tenantId,
        periodKey,
        postLimit: plan.monthlyPostLimit,
        postsUsed: 0,
        replyLimit: plan.monthlyReplyLimit,
        repliesUsed: 0,
        bonusPostCredits: 0,
        bonusReplyCredits: 0,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  if (await isSuperAdminTenant(tenantId)) {
    const unlimitedPlan = {
      ...plan.toObject(),
      name: 'Super Admin (Unlimited)',
      description: 'Unlimited platform access reserved strictly for SUPER_ADMIN accounts.',
      monthlyCredits: SUPER_ADMIN_UNLIMITED_LIMIT,
      vaultLimitMb: 10240,
      monthlyPostLimit: SUPER_ADMIN_UNLIMITED_LIMIT,
      monthlyReplyLimit: SUPER_ADMIN_UNLIMITED_LIMIT,
      maxWorkspaces: SUPER_ADMIN_UNLIMITED_LIMIT,
      maxChannels: SUPER_ADMIN_UNLIMITED_LIMIT,
      allowedPlatforms: [...ALL_SOCIAL_PLATFORMS],
    } as unknown as IPlan;
    const unlimitedLedger = {
      ...ledger.toObject(),
      postLimit: SUPER_ADMIN_UNLIMITED_LIMIT,
      replyLimit: SUPER_ADMIN_UNLIMITED_LIMIT,
    } as unknown as IUsageLedger;
    return { plan: unlimitedPlan, subscription, ledger: unlimitedLedger };
  }

  return { plan, subscription, ledger };
}

/**
 * Atomically reserves 1 post generation/publish unit before calling paid AI/FFmpeg actions.
 * Throws HTTP 402 `QUOTA_EXCEEDED` if the monthly limit is reached.
 */
export async function reservePostQuota(tenantId: string): Promise<IUsageLedger> {
  if (!tenantId) {
    throw new AppError('Organization context required for quota check', 403, 'FORBIDDEN');
  }

  const { ledger } = await ensureTenantBillingState(tenantId);
  const periodKey = getCurrentPeriodKey();

  if (await isSuperAdminTenant(tenantId)) {
    const updated = await UsageLedger.findOneAndUpdate(
      { tenantId, periodKey },
      {
        $inc: { postsUsed: 1 },
        $set: {
          postLimit: SUPER_ADMIN_UNLIMITED_LIMIT,
          replyLimit: SUPER_ADMIN_UNLIMITED_LIMIT,
        },
      },
      { returnDocument: 'after' },
    );
    return updated || ledger;
  }

  const updated = await UsageLedger.findOneAndUpdate(
    {
      tenantId,
      periodKey,
      $expr: { $lt: ['$postsUsed', '$postLimit'] },
    },
    { $inc: { postsUsed: 1 } },
    { returnDocument: 'after' },
  );

  if (!updated) {
    throw new AppError(
      `Monthly post limit (${ledger.postsUsed}/${ledger.postLimit}) reached. Upgrade your plan to continue.`,
      402,
      'QUOTA_EXCEEDED',
      {
        limit: ledger.postLimit,
        used: ledger.postsUsed,
        resource: 'posts',
      },
    );
  }

  return updated;
}

export const FREE_DAILY_TEXT_DRAFT_LIMIT = 3;

/**
 * Prevents bots/free accounts from spamming unlimited free AI Text drafts (`0 credits`).
 * Free accounts get `FREE_DAILY_TEXT_DRAFT_LIMIT` (3/day) + `monthlyPostLimit` (10/month).
 */
export async function reserveFreeTextDraftQuota(tenantId: string): Promise<void> {
  if (!tenantId || (await isSuperAdminTenant(tenantId))) return;
  const { plan, ledger } = await ensureTenantBillingState(tenantId);
  if (plan.code !== 'free') return;

  if (ledger.postsUsed >= ledger.postLimit) {
    throw new AppError(
      `Free monthly post limit (${ledger.postsUsed}/${ledger.postLimit}) reached. Upgrade to continue.`,
      402,
      'QUOTA_EXCEEDED',
      { limit: ledger.postLimit, used: ledger.postsUsed, resource: 'posts' },
    );
  }

  const dayKey = new Date().toISOString().slice(0, 10);
  const rl = await consumeRateLimit(
    `free-text-draft:${tenantId}:${dayKey}`,
    FREE_DAILY_TEXT_DRAFT_LIMIT,
    86_400,
  );
  if (!rl.allowed) {
    throw new AppError(
      `Free plan daily AI text draft limit (${FREE_DAILY_TEXT_DRAFT_LIMIT}/day) reached. Upgrade for unlimited AI text drafts.`,
      429,
      'QUOTA_EXCEEDED',
      { limit: FREE_DAILY_TEXT_DRAFT_LIMIT, resource: 'free_text_drafts' },
    );
  }
}

/**
 * Releases 1 reserved post quota unit if generation fails before consuming paid generation/publishing.
 */
export async function releasePostQuota(tenantId: string): Promise<void> {
  if (!tenantId) return;
  const periodKey = getCurrentPeriodKey();
  await UsageLedger.findOneAndUpdate(
    { tenantId, periodKey, postsUsed: { $gt: 0 } },
    { $inc: { postsUsed: -1 } },
  );
}

/**
 * Atomically reserves 1 comment/DM auto-reply unit before calling LLM auto-reply.
 * Returns `{ reserved: false }` when exhausted so callers can still log safely without throwing.
 */
export async function reserveReplyQuota(
  tenantId: string,
): Promise<{ reserved: boolean; ledger: IUsageLedger }> {
  const { ledger } = await ensureTenantBillingState(tenantId);
  const periodKey = getCurrentPeriodKey();

  if (await isSuperAdminTenant(tenantId)) {
    const updated = await UsageLedger.findOneAndUpdate(
      { tenantId, periodKey },
      {
        $inc: { repliesUsed: 1 },
        $set: {
          postLimit: SUPER_ADMIN_UNLIMITED_LIMIT,
          replyLimit: SUPER_ADMIN_UNLIMITED_LIMIT,
        },
      },
      { returnDocument: 'after' },
    );
    return { reserved: true, ledger: updated || ledger };
  }

  const updated = await UsageLedger.findOneAndUpdate(
    {
      tenantId,
      periodKey,
      $expr: { $lt: ['$repliesUsed', '$replyLimit'] },
    },
    { $inc: { repliesUsed: 1 } },
    { returnDocument: 'after' },
  );

  if (!updated) {
    return { reserved: false, ledger };
  }
  return { reserved: true, ledger: updated };
}

/**
 * Ensures the tenant has not exceeded its plan's `maxWorkspaces` allowance.
 */
export async function assertWorkspaceQuotaAvailable(tenantId: string): Promise<void> {
  if (await isSuperAdminTenant(tenantId)) {
    return;
  }
  const { plan } = await ensureTenantBillingState(tenantId);
  const currentCount = await WorkspaceConfig.countDocuments({ tenantId });
  if (currentCount >= plan.maxWorkspaces) {
    throw new AppError(
      `Workspace limit (${currentCount}/${plan.maxWorkspaces}) reached on ${plan.name} plan. Upgrade to add more workspaces.`,
      402,
      'QUOTA_EXCEEDED',
      {
        limit: plan.maxWorkspaces,
        used: currentCount,
        resource: 'workspaces',
      },
    );
  }
}

/**
 * Ensures the tenant is allowed to connect `platform` and has remaining `maxChannels` capacity.
 */
export async function assertChannelQuotaAvailable(
  tenantId: string,
  platform: SocialPlatform,
): Promise<void> {
  if (await isSuperAdminTenant(tenantId)) {
    return;
  }
  const { plan } = await ensureTenantBillingState(tenantId);
  if (!plan.allowedPlatforms.includes(platform)) {
    throw new AppError(
      `Platform "${platform}" is not included in your ${plan.name} plan. Upgrade to connect ${platform}.`,
      402,
      'QUOTA_EXCEEDED',
      {
        platform,
        allowedPlatforms: plan.allowedPlatforms,
        resource: 'channels',
      },
    );
  }

  const currentCount = await SocialChannel.countDocuments({
    tenantId,
    status: { $ne: 'disconnected' },
  });
  if (currentCount >= plan.maxChannels) {
    throw new AppError(
      `SocialChannel limit (${currentCount}/${plan.maxChannels}) reached on ${plan.name} plan. Upgrade to connect more channels.`,
      402,
      'QUOTA_EXCEEDED',
      {
        limit: plan.maxChannels,
        used: currentCount,
        resource: 'channels',
      },
    );
  }
}

/**
 * Allows `SUPER_ADMIN` to grant promotional quota overrides on the current month's ledger.
 */
export async function overrideTenantQuota(params: {
  tenantId: string;
  postLimit?: number;
  replyLimit?: number;
}): Promise<IUsageLedger> {
  await ensureTenantBillingState(params.tenantId);
  const periodKey = getCurrentPeriodKey();

  const setFields: Record<string, number> = {};
  if (typeof params.postLimit === 'number' && params.postLimit >= 0) {
    setFields.postLimit = Math.floor(params.postLimit);
  }
  if (typeof params.replyLimit === 'number' && params.replyLimit >= 0) {
    setFields.replyLimit = Math.floor(params.replyLimit);
  }

  if (Object.keys(setFields).length === 0) {
    throw new AppError(
      'Provide postLimit and/or replyLimit to override quota',
      400,
      'VALIDATION_ERROR',
    );
  }

  const updated = await UsageLedger.findOneAndUpdate(
    { tenantId: params.tenantId, periodKey },
    { $set: setFields },
    { returnDocument: 'after' },
  );

  if (!updated) {
    throw new AppError('Usage ledger not found', 404, 'NOT_FOUND');
  }
  return updated;
}

/**
 * Atomically adds bonus post and/or reply credits onto the tenant's active monthly UsageLedger.
 * Used by both paid one-time top-up packs and Admin/Maintenance influencer credit grants.
 */
export async function addTenantBonusCredits(params: {
  tenantId: string;
  addPosts?: number;
  addReplies?: number;
}): Promise<IUsageLedger> {
  const addPosts =
    typeof params.addPosts === 'number' && Number.isFinite(params.addPosts) && params.addPosts > 0
      ? Math.floor(params.addPosts)
      : 0;
  const addReplies =
    typeof params.addReplies === 'number' &&
    Number.isFinite(params.addReplies) &&
    params.addReplies > 0
      ? Math.floor(params.addReplies)
      : 0;

  if (addPosts <= 0 && addReplies <= 0) {
    throw new AppError(
      'Provide a positive addPosts and/or addReplies credit amount',
      400,
      'VALIDATION_ERROR',
    );
  }

  await ensureTenantBillingState(params.tenantId);
  const periodKey = getCurrentPeriodKey();

  const updated = await UsageLedger.findOneAndUpdate(
    { tenantId: params.tenantId, periodKey },
    {
      $inc: {
        postLimit: addPosts,
        replyLimit: addReplies,
        bonusPostCredits: addPosts,
        bonusReplyCredits: addReplies,
      },
    },
    { returnDocument: 'after' },
  );

  if (!updated) {
    throw new AppError('Usage ledger not found', 404, 'NOT_FOUND');
  }
  return updated;
}

/**
 * Grants a promotional plan (e.g. Growth/Agency for influencers) without payment,
 * preserving any existing bonus credits on the active monthly UsageLedger.
 */
export async function grantTenantPromoPlan(params: {
  tenantId: string;
  planCode: PlanCode;
  durationDays?: number;
}): Promise<{ subscription: ISubscription; ledger: IUsageLedger; plan: IPlan }> {
  await ensureDefaultPlans();
  const plan = await Plan.findOne({ code: params.planCode });
  if (!plan) {
    throw new AppError(`Plan "${params.planCode}" not found`, 404, 'NOT_FOUND');
  }

  const days =
    typeof params.durationDays === 'number' && Number.isFinite(params.durationDays)
      ? Math.min(Math.max(Math.floor(params.durationDays), 1), 3650)
      : 30;

  const { ledger: currentLedger } = await ensureTenantBillingState(params.tenantId);
  const now = new Date();
  const periodEnd = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

  const subscription = await Subscription.findOneAndUpdate(
    { tenantId: params.tenantId },
    {
      $set: {
        planCode: plan.code,
        status: plan.code === 'free' ? 'free' : 'active',
        provider: plan.code === 'free' ? 'none' : 'promo',
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        cancelAtPeriodEnd: false,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  if (!subscription) {
    throw new AppError('Subscription record not found', 404, 'NOT_FOUND');
  }

  const existingBonusPosts = currentLedger.bonusPostCredits || 0;
  const existingBonusReplies = currentLedger.bonusReplyCredits || 0;
  const nextPostLimit = Math.max(
    currentLedger.postLimit,
    plan.monthlyPostLimit + existingBonusPosts,
  );
  const nextReplyLimit = Math.max(
    currentLedger.replyLimit,
    plan.monthlyReplyLimit + existingBonusReplies,
  );

  const periodKey = getCurrentPeriodKey(now);
  const updatedLedger = await UsageLedger.findOneAndUpdate(
    { tenantId: params.tenantId, periodKey },
    {
      $set: {
        postLimit: nextPostLimit,
        replyLimit: nextReplyLimit,
      },
    },
    { returnDocument: 'after' },
  );

  if (!updatedLedger) {
    throw new AppError('Usage ledger not found', 404, 'NOT_FOUND');
  }

  return { subscription, ledger: updatedLedger, plan };
}
