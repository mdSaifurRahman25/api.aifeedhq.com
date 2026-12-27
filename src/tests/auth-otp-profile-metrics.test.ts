import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { ObjectId } from 'mongodb';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
import {
  isNonDeliverableTestEmail,
  MailPayload,
  sendMail,
  setTestMailerHandler,
} from '../core/mailer.js';
import {
  annotateMetaTokenExpiryError,
  isValidIanaTimeZone,
  parseZonedDateTime,
} from '../core/timezone.js';
import { AuditLog } from '../modules/admin/auditLog.model.js';
import {
  DEFAULT_GLOBAL_IMAGE_BRAIN,
  DEFAULT_GLOBAL_TEXT_BRAIN,
  getActiveOverlayFonts,
  getActiveRunwareModels,
  getActiveTextModels,
  getActiveTtsConfig,
  invalidateAiPlatformSettingsCache,
  RANDOM_BENGALI_OVERLAY_FONTS,
} from '../modules/admin/platformSettings.service.js';
import { PlatformSettings } from '../modules/admin/platformSettings.model.js';
import {
  generatePostPlan,
  sanitizeSocialPlainText,
} from '../modules/content/textGenerator.service.js';
import {
  PaymentTransaction,
  Subscription,
  UsageLedger,
} from '../modules/billing/billing.model.js';
import { SocialChannel } from '../modules/channels/channels.model.js';
import { markChannelTokenExpiredIfAuthError } from '../modules/channels/channels.service.js';
import {
  buildMotionGraphicsAssContent,
  buildReelAssContent,
  checkFfmpegAvailable,
  extractSpeechPoseLevels,
  extractSpeechSpeakingBuckets,
  formatAssLineWithLanguageFonts,
  getAudioDurationSec,
  renderImageWithHeadlineOverlay,
  renderMotionGraphicsReel,
  resolveFfmpegBinary,
  trimSpeechClipAudio,
} from '../modules/content/ffmpeg.service.js';
import {
  BUILT_IN_FINANCE_SCENES,
  matchFinanceSceneForText,
  resolveFinanceSceneAssetPath,
} from '../modules/content/financeLibrary.js';
import {
  resolveEdgeVoiceForText,
  resolveWorkspaceVoiceOverride,
  synthesizeSpeech,
} from '../modules/content/tts.service.js';
import {
  completeMobileOauthPollSession,
  isAllowedMobileRedirectUri,
  storeMobileOauthCode,
} from '../modules/auth/mobileOauth.service.js';
import { InteractionLog } from '../modules/interactions/interactions.model.js';
import { PostLog } from '../modules/posts/posts.model.js';
import { UserProfile } from '../modules/profile/profile.model.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `otp-prof-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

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
  } = {},
): Promise<{ status: number; json: T; rawText: string; setCookies: string[] }> {
  const headers: Record<string, string> = {
    Origin: getAllowedOrigins()[0] || 'http://localhost:3000',
    ...(options.headers || {}),
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.tenantId) headers['X-Tenant-Id'] = options.tenantId;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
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

function extractSixDigitOtp(mail: MailPayload): string {
  const match = mail.subject.match(/\b(\d{6})\b/) || mail.text.match(/\b(\d{6})\b/);
  return match?.[1] || '';
}

async function restorePlatformSettingsSnapshot(
  snapshot: object | null,
): Promise<void> {
  await PlatformSettings.deleteMany({});
  if (snapshot) {
    const restorable = { ...(snapshot as Record<string, unknown>) };
    delete restorable._id;
    delete restorable.createdAt;
    delete restorable.updatedAt;
    await PlatformSettings.create(restorable);
  }
  invalidateAiPlatformSettingsCache();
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
    throw new Error('Failed to bind HTTP server');
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  setTestMailerHandler(null);
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  if (createdTenantIds.length > 0) {
    await AuditLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await SocialChannel.deleteMany({ tenantId: { $in: createdTenantIds } });
    await PostLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await InteractionLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await WorkspaceConfig.deleteMany({ tenantId: { $in: createdTenantIds } });
    await PaymentTransaction.deleteMany({ tenantId: { $in: createdTenantIds } });
    await UsageLedger.deleteMany({ tenantId: { $in: createdTenantIds } });
    await Subscription.deleteMany({ tenantId: { $in: createdTenantIds } });
    await TenantMember.deleteMany({ tenantId: { $in: createdTenantIds } });
    await Tenant.deleteMany({ _id: { $in: createdTenantIds } });
  }

  if (createdUserIds.length > 0) {
    await UserProfile.deleteMany({ userId: { $in: createdUserIds } });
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

test('Auth Email OTP verification, SMTP mailer hook, User Profile CRUD, and Dashboard Metrics aggregation', async () => {
  const sentMails: MailPayload[] = [];
  setTestMailerHandler(async (mail) => {
    sentMails.push(mail);
  });

  const email = `${runTag}-user@example.com`;
  const password = 'StrongPassword#2026!';

  // 1. Signup triggers 6-digit verification OTP email automatically
  const signUpRes = await apiRequest<{ user?: { id: string } }>(
    '/api/auth/sign-up/email',
    {
      method: 'POST',
      body: { email, password, name: 'OTP Test User' },
    },
  );
  assert.equal(signUpRes.status, 200, signUpRes.rawText);
  const userId = signUpRes.json.user?.id || '';
  assert.ok(userId);
  createdUserIds.push(userId);

  const firstCookie = cookieFromSetCookies(signUpRes.setCookies);
  const meBefore = await apiRequest<{
    ok: boolean;
    data: { user: { emailVerified?: boolean }; tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: firstCookie });
  assert.equal(meBefore.status, 200);
  assert.equal(meBefore.json.data.user.emailVerified, false);
  const tenantId = meBefore.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  // Verify 6-digit OTP was emailed via SMTP mailer
  const verifyMail = sentMails.find((m) => m.to === email);
  assert.ok(verifyMail, 'Verification OTP email must be dispatched on signup');
  const otp = extractSixDigitOtp(verifyMail);
  assert.match(otp, /^\d{6}$/);

  // 2. Wrong OTP is rejected with 400
  const wrongOtpRes = await apiRequest('/api/auth/email-otp/verify-email', {
    method: 'POST',
    body: { email, otp: '000000' },
  });
  assert.notEqual(wrongOtpRes.status, 200, 'Wrong OTP must not verify email');

  // 3. Correct OTP verifies email & updates /api/v1/me -> emailVerified: true
  const rightOtpRes = await apiRequest('/api/auth/email-otp/verify-email', {
    method: 'POST',
    body: { email, otp },
  });
  assert.equal(rightOtpRes.status, 200, rightOtpRes.rawText);

  const meAfter = await apiRequest<{
    ok: boolean;
    data: { user: { emailVerified?: boolean } };
  }>('/api/v1/me', { cookie: firstCookie });
  assert.equal(meAfter.json.data.user.emailVerified, true);

  // 4. Sign in directly using Email OTP
  sentMails.length = 0;
  const sendLoginOtpRes = await apiRequest('/api/auth/email-otp/send-verification-otp', {
    method: 'POST',
    body: { email, type: 'sign-in' },
  });
  assert.equal(sendLoginOtpRes.status, 200, sendLoginOtpRes.rawText);
  const loginOtp = extractSixDigitOtp(sentMails[0]);
  assert.match(loginOtp, /^\d{6}$/);

  const otpLoginRes = await apiRequest<{ user?: { id: string } }>(
    '/api/auth/sign-in/email-otp',
    {
      method: 'POST',
      body: { email, otp: loginOtp },
    },
  );
  assert.equal(otpLoginRes.status, 200, otpLoginRes.rawText);
  const otpCookie = cookieFromSetCookies(otpLoginRes.setCookies);
  assert.ok(otpCookie);

  // 5. Profile GET + PATCH (name, phone, socialLinks)
  const patchProfRes = await apiRequest<{
    ok: boolean;
    data: {
      user: { name: string; emailVerified: boolean };
      profile: {
        phone: string;
        bio: string;
        socialLinks: { linkedin: string; x: string };
      };
    };
  }>('/api/v1/profile', {
    method: 'PATCH',
    cookie: otpCookie,
    body: {
      name: 'Saifur Rahman Updated',
      phone: '+8801712345678',
      bio: 'Automation Builder',
      socialLinks: {
        linkedin: 'https://linkedin.com/in/saifur',
        x: 'https://x.com/saifur',
      },
    },
  });
  assert.equal(patchProfRes.status, 200, patchProfRes.rawText);
  assert.equal(patchProfRes.json.data.user.name, 'Saifur Rahman Updated');
  assert.equal(patchProfRes.json.data.user.emailVerified, true);
  assert.equal(patchProfRes.json.data.profile.phone, '+8801712345678');
  assert.equal(
    patchProfRes.json.data.profile.socialLinks.linkedin,
    'https://linkedin.com/in/saifur',
  );

  // Verify 3-pose talking presenter upload (>100KB payload) + clear in Profile
  const largeSampleBuf = await fs.readFile(
    path.resolve(process.cwd(), 'assets', 'characters', 'human-01.png'),
  );
  const largePngDataUrl = `data:image/png;base64,${largeSampleBuf.toString('base64')}`;
  assert.ok(largePngDataUrl.length > 120_000, 'Sample pose payload should exceed 100KB default limit');
  const tinyPngDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  for (const pose of ['closed', 'half', 'open'] as const) {
    const poseRes = await apiRequest<{
      ok: boolean;
      data: {
        profile: {
          talkingCharacter?: {
            closedUrl?: string;
            halfUrl?: string;
            openUrl?: string;
          };
        };
      };
    }>('/api/v1/profile/character-pose', {
      method: 'POST',
      cookie: otpCookie,
      body: { pose, dataUrl: pose === 'closed' ? largePngDataUrl : tinyPngDataUrl },
    });
    assert.equal(poseRes.status, 201, poseRes.rawText);
    const tc = poseRes.json.data.profile.talkingCharacter;
    assert.ok(tc?.[`${pose}Url`], `Expected ${pose}Url to be saved`);
    if (pose === 'closed') {
      const savedUrl = new URL(tc.closedUrl!);
      assert.ok(
        savedUrl.pathname.includes('/api/v1/profile/character-pose/'),
        `Expected persistent DB-backed character-pose route, got ${tc.closedUrl}`,
      );
      const serveRes = await fetch(`${baseUrl}${savedUrl.pathname}${savedUrl.search}`);
      assert.equal(serveRes.status, 200);
      assert.equal(serveRes.headers.get('content-type'), 'image/png');
      const servedBuf = Buffer.from(await serveRes.arrayBuffer());
      assert.equal(servedBuf.byteLength, largeSampleBuf.byteLength);
    }
  }
  // Verify serving remains available after profile GET reload without any ephemeral upload files
  const reloadProfileRes = await apiRequest<{
    ok: boolean;
    data: { profile: { talkingCharacter?: { closedUrl?: string } } };
  }>('/api/v1/profile', { cookie: otpCookie });
  assert.equal(reloadProfileRes.status, 200);
  const reloadedClosed = reloadProfileRes.json.data.profile.talkingCharacter?.closedUrl;
  assert.ok(reloadedClosed);

  const clearPoseRes = await apiRequest<{
    ok: boolean;
    data: {
      profile: {
        talkingCharacter?: { closedUrl?: string; halfUrl?: string; openUrl?: string };
      };
    };
  }>('/api/v1/profile', {
    method: 'PATCH',
    cookie: otpCookie,
    body: { clearTalkingCharacter: true },
  });
  assert.equal(clearPoseRes.status, 200);
  assert.equal(clearPoseRes.json.data.profile.talkingCharacter?.closedUrl, '');
  assert.equal(clearPoseRes.json.data.profile.talkingCharacter?.halfUrl, '');
  assert.equal(clearPoseRes.json.data.profile.talkingCharacter?.openUrl, '');
  const clearedParsed = new URL(reloadedClosed);
  const afterClearServe = await fetch(`${baseUrl}${clearedParsed.pathname}`);
  assert.equal(afterClearServe.status, 404);

  // 6. Dashboard Metrics endpoint (/api/v1/posts/metrics)
  const wsRes = await apiRequest<{
    ok: boolean;
    data: { workspace: { id: string } };
  }>('/api/v1/workspaces', {
    method: 'POST',
    cookie: otpCookie,
    tenantId,
    body: { name: `Metrics WS ${runTag}` },
  });
  assert.equal(wsRes.status, 201);
  const workspaceId = wsRes.json.data.workspace.id;

  await PostLog.create([
    {
      userId,
      tenantId,
      workspaceId,
      platform: 'facebook',
      postId: `p-pub-${runTag}`,
      postType: 'Text',
      topic: 'Published Topic',
      status: 'Published',
      scheduledTime: new Date(),
    },
    {
      userId,
      tenantId,
      workspaceId,
      platform: 'facebook',
      postId: `p-fail-${runTag}`,
      postType: 'Text',
      topic: 'Failed Topic',
      status: 'Failed',
      errorLogs: 'Mock error',
      scheduledTime: new Date(),
    },
    {
      userId,
      tenantId,
      workspaceId,
      platform: 'instagram',
      postId: `p-q-${runTag}`,
      postType: 'Image',
      topic: 'Queued Topic',
      status: 'QUEUED',
      scheduledTime: new Date(Date.now() + 60_000),
    },
  ]);

  await InteractionLog.create({
    userId,
    tenantId,
    workspaceId,
    platform: 'facebook',
    type: 'comment',
    senderId: 'sender-1',
    userText: 'Nice post!',
    aiReplyText: 'Thank you!',
  });

  const metricsRes = await apiRequest<{
    ok: boolean;
    data: {
      counts: { total: number; published: number; failed: number; queued: number };
      successRatePercent: number;
      interactions: { total: number; comments: number; messages: number };
      workspacesCount: number;
    };
  }>('/api/v1/posts/metrics', {
    cookie: otpCookie,
    tenantId,
  });
  assert.equal(metricsRes.status, 200, metricsRes.rawText);
  assert.equal(metricsRes.json.data.counts.total, 3);
  assert.equal(metricsRes.json.data.counts.published, 1);
  assert.equal(metricsRes.json.data.counts.failed, 1);
  assert.equal(metricsRes.json.data.counts.queued, 1);
  assert.equal(metricsRes.json.data.successRatePercent, 50);
  assert.equal(metricsRes.json.data.interactions.comments, 1);
  assert.equal(metricsRes.json.data.workspacesCount, 1);

  const providersRes = await apiRequest<{
    ok: boolean;
    data: { google: boolean };
  }>('/api/v1/auth/providers');
  assert.equal(providersRes.status, 200, providersRes.rawText);
  assert.equal(providersRes.json.ok, true);
  assert.equal(typeof providersRes.json.data.google, 'boolean');

  // Verify synthetic test addresses never dispatch real SMTP emails (preventing Gmail bounce spam)
  setTestMailerHandler(null);
  assert.equal(isNonDeliverableTestEmail('slice3-test@example.test'), true);
  assert.equal(isNonDeliverableTestEmail('real.user@gmail.com'), false);
  const skippedRes = await sendMail({
    to: 'bounce-guard@example.test',
    subject: 'Test bounce guard',
    text: 'Should never hit SMTP',
  });
  assert.deepEqual(skippedRes, { sent: false, mode: 'skipped' });
});

test('per-account/workspace timezone auto-detection, zoned scheduling, and Meta PST error annotation', async () => {
  // 1. Verify IANA zoned date-time parsing across Dhaka, New York (EST & EDT), and Feb 30 rollover
  assert.equal(isValidIanaTimeZone('America/New_York'), true);
  assert.equal(isValidIanaTimeZone('Asia/Dhaka'), true);
  assert.equal(isValidIanaTimeZone('Mars/Olympus'), false);

  const dhakaPost = parseZonedDateTime('2026-12-01', '22:00', 'Asia/Dhaka');
  assert.ok(dhakaPost);
  assert.equal(dhakaPost.toISOString(), '2026-12-01T16:00:00.000Z');

  // Dec 1 is EST (-05:00) in New York: 11:00 EST == 16:00 UTC
  const nyWinterPost = parseZonedDateTime('2026-12-01', '11:00', 'America/New_York');
  assert.ok(nyWinterPost);
  assert.equal(nyWinterPost.toISOString(), '2026-12-01T16:00:00.000Z');

  // Jul 15 is EDT (-04:00) in New York: 12:00 EDT == 16:00 UTC
  const nySummerPost = parseZonedDateTime('2026-07-15', '12:00', 'America/New_York');
  assert.ok(nySummerPost);
  assert.equal(nySummerPost.toISOString(), '2026-07-15T16:00:00.000Z');

  assert.equal(parseZonedDateTime('2026-02-30', '10:00', 'America/New_York'), null);

  // 2. Verify Meta PST token expiry message gets annotated cleanly into user's local timezone
  const metaErr =
    'Error validating access token: Session has expired on Tuesday, 01-Dec-26 08:00:00 PST. The current time is Tuesday, 01-Dec-26 08:02:10 PST.';
  const bdAnnotated = annotateMetaTokenExpiryError(metaErr, 'Asia/Dhaka');
  assert.match(bdAnnotated, /Local time \(Asia\/Dhaka\)/);
  assert.match(bdAnnotated, /10:00:00 PM/);

  const nyAnnotated = annotateMetaTokenExpiryError(metaErr, 'America/New_York');
  assert.match(nyAnnotated, /Local time \(America\/New_York\)/);
  assert.match(nyAnnotated, /11:00:00 AM/);

  // 3. Verify X-Timezone auto-detect on /api/v1/me for a fresh US user
  const usEmail = `us-tz-${runTag}@example.test`;
  const signupRes = await apiRequest<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: {
      name: 'US Creator',
      email: usEmail,
      password: 'TestPassword!123',
    },
  });
  assert.equal(signupRes.status, 200, signupRes.rawText);
  const usCookie = cookieFromSetCookies(signupRes.setCookies);
  const usUserId = signupRes.json.user?.id || '';
  assert.ok(usUserId);
  createdUserIds.push(usUserId);

  const meRes = await apiRequest<{
    ok: boolean;
    data: {
      user: { timezone: string };
      tenants: Array<{ id: string }>;
    };
  }>('/api/v1/me', {
    cookie: usCookie,
    headers: { 'X-Timezone': 'America/New_York' },
  });
  assert.equal(meRes.status, 200, meRes.rawText);
  assert.equal(meRes.json.data.user.timezone, 'America/New_York');
  const usTenantId = meRes.json.data.tenants[0]?.id || '';
  assert.ok(usTenantId);
  createdTenantIds.push(usTenantId);

  // Workspace timezone override + invalid timezone validation
  const invalidTzRes = await apiRequest('/api/v1/profile', {
    method: 'PATCH',
    cookie: usCookie,
    tenantId: usTenantId,
    body: { timezone: 'Invalid/Zone' },
  });
  assert.equal(invalidTzRes.status, 400);

  const wsCreate = await apiRequest<{ ok: boolean; data: { workspace: { id: string; timezone: string } } }>(
    '/api/v1/workspaces',
    {
      method: 'POST',
      cookie: usCookie,
      tenantId: usTenantId,
      body: { name: 'London Brand', timezone: 'Europe/London' },
    },
  );
  assert.equal(wsCreate.status, 201, wsCreate.rawText);
  assert.equal(wsCreate.json.data.workspace.timezone, 'Europe/London');

  // 4. Verify markChannelTokenExpiredIfAuthError marks channel token_expired on Meta 190 error
  const ch = await SocialChannel.create({
    tenantId: usTenantId,
    workspaceId: wsCreate.json.data.workspace.id,
    platform: 'facebook',
    externalAccountId: `fb-${runTag}`,
    displayName: 'The Wealth Blueprint',
    encryptedAccessToken: 'encrypted-placeholder',
    status: 'connected',
  });
  await markChannelTokenExpiredIfAuthError(ch._id.toString(), new Error(metaErr));
  const reloadedCh = await SocialChannel.findById(ch._id);
  assert.equal(reloadedCh?.status, 'token_expired');

  // 5. Verify CORS preflight allows X-Timezone header from web app
  const preflight = await fetch(`${baseUrl}/api/v1/me`, {
    method: 'OPTIONS',
    headers: {
      Origin: getAllowedOrigins()[0] || 'http://localhost:3000',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization,x-tenant-id,x-timezone',
    },
  });
  assert.equal(preflight.status, 204);
  const allowHeaders = (preflight.headers.get('access-control-allow-headers') || '').toLowerCase();
  assert.ok(allowHeaders.includes('x-timezone'), `Missing X-Timezone in ${allowHeaders}`);

  // 6. Verify robots.txt and X-Robots-Tag permanently block indexing on api.aifeedhq.com
  const robotsRes = await fetch(`${baseUrl}/robots.txt`);
  assert.equal(robotsRes.status, 200);
  const robotsTxt = await robotsRes.text();
  assert.match(robotsTxt, /User-agent:\s*\*/i);
  assert.match(robotsTxt, /Disallow:\s*\//i);
  assert.equal(
    robotsRes.headers.get('x-robots-tag'),
    'noindex, nofollow, noarchive',
  );

  // 7. Verify Hind Siliguri + Calibri/Carlito mixed-script ASS overlay formatting & real FFmpeg render
  const formattedAss = formatAssLineWithLanguageFonts(
    'বাংলাদেশের জন্য বাজেট 50-30-20 ফর্মুলা',
    'Hind Siliguri',
    'Carlito',
  );
  assert.equal(
    formattedAss,
    'বাংলাদেশের জন্য বাজেট {\\fnCarlito}50-30-20{\\fnHind Siliguri} ফর্মুলা',
  );

  const reelAss = buildReelAssContent({
    scriptText: 'সুদের এই লুকানো ঝুঁকিগুলো 0% EMI তে ⚠️ #finance',
    durationSec: 10,
    bengaliFont: 'Hind Siliguri',
    latinFont: 'Calibri',
    subtitleOptions: {
      enabled: true,
      size: 'large',
      position: 'bottom',
      style: 'pill',
      segments: [
        { text: 'সুদের এই লুকানো ঝুঁকিগুলো', startSec: 0, endSec: 5 },
        { text: '0% EMI তে ⚠️ #finance', startSec: 5, endSec: 10 },
      ],
    },
  });
  assert.match(reelAss, /PlayResX: 1080/);
  assert.match(reelAss, /PlayResY: 1920/);
  assert.match(reelAss, /Style: ReelCaption,Hind Siliguri,82,/);
  assert.match(reelAss, /\{\\fnCalibri\}0% EMI\{\\fnHind Siliguri\}/);
  assert.equal(/⚠️|#finance/.test(reelAss), false);
  assert.equal(
    buildReelAssContent({
      scriptText: 'কিছু কথা',
      durationSec: 4,
      bengaliFont: 'Hind Siliguri',
      latinFont: 'Calibri',
      subtitleOptions: { enabled: false },
    }),
    '',
  );

  assert.equal(
    resolveEdgeVoiceForText('ক্রেডিট কার্ডের লুকানো খরচ'),
    'bn-BD-PradeepNeural',
  );
  assert.equal(
    resolveEdgeVoiceForText('ক্রেডিট কার্ডের লুকানো খরচ', 'bn-BD-NabanitaNeural'),
    'bn-BD-NabanitaNeural',
  );
  assert.equal(
    resolveEdgeVoiceForText('Credit card hidden interest traps', 'bn-BD-PradeepNeural'),
    'en-US-AriaNeural',
  );

  const ffmpegStatus = await checkFfmpegAvailable();
  if (ffmpegStatus.available) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-font-test-'));
    try {
      const samplePng = path.join(tmpDir, 'sample.png');
      const renderedPng = path.join(tmpDir, 'out.png');
      await promisify(execFile)(resolveFfmpegBinary(), [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=0x1e293b:s=512x512',
        '-frames:v',
        '1',
        samplePng,
      ]);
      const ok = await renderImageWithHeadlineOverlay({
        imagePath: samplePng,
        headline: 'বাংলাদেশের জন্য 50-30-20 বাজেট ফর্মুলা',
        outputPath: renderedPng,
        tempDir: tmpDir,
      });
      assert.equal(ok, true);
      const stat = await fs.stat(renderedPng);
      assert.ok(stat.size > 1000);

      const motionMp4 = path.join(tmpDir, 'test-motion-reel.mp4');
      const speechPulseAudio = path.join(tmpDir, 'pulse.mp3');
      await promisify(execFile)(resolveFfmpegBinary(), [
        '-y',
        '-f',
        'lavfi',
        '-i',
        "aevalsrc=0.4*sin(2*PI*280*t)*lt(mod(t\\,0.35)\\,0.22):s=24000:d=4.0",
        '-q:a',
        '9',
        '-acodec',
        'libmp3lame',
        speechPulseAudio,
      ]);
      await renderMotionGraphicsReel({
        scenes: [
          {
            badge: 'ধাপ ০১',
            headline: 'আয়ের ৫০% রাখুন প্রয়োজনে',
            subtext: 'মাসিক বাজেটের প্রথম স্বর্ণসূত্র',
            narration: 'প্রথমত আপনার আয়ের পঞ্চাশ শতাংশ রাখুন।',
            durationSec: 5,
            imagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-01.png'),
            talkImagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-01-talk.png'),
            sceneVisualPath: resolveFinanceSceneAssetPath('fin-05'),
            visualMotion: 'zoom_in',
            visualEnterFrom: 'left',
            charEnterFrom: 'right',
            imageLayout: 'mascot',
          },
          {
            badge: 'ধাপ ০২',
            headline: 'ভবিষ্যতের জন্য সঞ্চয় গড়ুন',
            subtext: 'জরুরি ফান্ড আপনাকে সুরক্ষিত রাখবে',
            narration: 'দ্বিতীয়ত প্রতি মাসে বিশ শতাংশ সঞ্চয় করুন।',
            durationSec: 5,
            imagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-05.png'),
            talkImagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-05-talk.png'),
            sceneVisualPath: resolveFinanceSceneAssetPath('fin-02'),
            visualMotion: 'zoom_out',
            visualEnterFrom: 'bottom',
            charEnterFrom: 'top',
            imageLayout: 'mascot',
          },
        ],
        audioPath: speechPulseAudio,
        sceneDurationsSec: [2, 2],
        fixedCardDurationSec: 5,
        stageMode: 'character',
        layoutPreset: 'corner_middle',
        outputPath: motionMp4,
        tempDir: tmpDir,
        backdropTheme: 'indigo_aurora',
        colorLook: 'crisp',
        colorTuning: { brightness: 0.04, contrast: 1.06, saturation: 1.12 },
        hookOverlay: { text: '৫০/৩০/২০ বাজেট নিয়ম', style: 'pill', durationMode: 'intro' },
        watermark: { imagePath: samplePng, position: 'top-right', opacity: 0.7, size: 'small' },
        audioMix: { voiceVolume: 1.0, musicVolume: 0.14, musicPreset: 'ambient_warm' },
        fastPreset: true,
        subtitleOptions: {
          enabled: true,
          size: 'large',
          fontSizePx: 70,
          position: 'bottom',
          style: 'pill',
          segments: [
            { text: 'প্রথমত আপনার আয়ের পঞ্চাশ শতাংশ রাখুন।', startSec: 0, endSec: 2 },
            { text: 'দ্বিতীয়ত প্রতি মাসে বিশ শতাংশ সঞ্চয় করুন।', startSec: 2, endSec: 4 },
          ],
        },
      });
      const motionStat = await fs.stat(motionMp4);
      assert.ok(motionStat.size > 5000);

      // Verify rendered video strictly stops when spoken voice finishes (no trailing silent video)
      const voiceDur = await getAudioDurationSec(speechPulseAudio);
      const videoDur = await getAudioDurationSec(motionMp4);
      assert.ok(
        Math.abs(videoDur - voiceDur) < 0.45,
        `Expected video duration (${videoDur}s) to match voice duration (${voiceDur}s) without silent tail`,
      );

      // Verify unified Character Stage ASS layout locks subtitles cleanly at Top regardless of layoutPreset
      const topAss = buildMotionGraphicsAssContent({
        scenes: [
          { headline: 'হ্যালো', narration: 'টেস্ট সাবটাইটেল উপরে', startSec: 0, endSec: 2 },
        ],
        totalDurationSec: 2,
        bengaliFont: 'Noto Sans Bengali',
        latinFont: 'Noto Sans',
        stageMode: 'character',
        layoutPreset: 'bottom_top',
      });
      assert.ok(topAss.includes(',84,') && topAss.includes(',8,68,68,290,1'));

      const middleAss = buildMotionGraphicsAssContent({
        scenes: [
          { headline: 'হ্যালো', narration: 'বড় টপ সাবটাইটেল', startSec: 0, endSec: 2 },
        ],
        totalDurationSec: 2,
        bengaliFont: 'Noto Sans Bengali',
        latinFont: 'Noto Sans',
        stageMode: 'character',
        layoutPreset: 'corner_middle',
      });
      assert.ok(middleAss.includes(',84,') && middleAss.includes(',8,68,68,290,1'));

      const customFontAss = buildMotionGraphicsAssContent({
        scenes: [
          { headline: 'হ্যালো', narration: 'কাস্টম ফন্ট সাইজ টেস্ট', startSec: 0, endSec: 2 },
        ],
        totalDurationSec: 2,
        bengaliFont: 'Noto Sans Bengali',
        latinFont: 'Noto Sans',
        stageMode: 'character',
        subtitleOptions: { fontSizePx: 70 },
      });
      assert.ok(customFontAss.includes(',70,') && customFontAss.includes(',8,68,68,290,1'));

      // Verify trimSpeechClipAudio removes cloned-voice pause + trailing ambient speaker hallucination
      const noisyTailRawMp3 = path.join(tmpDir, 'noisy-clone-tail-raw.mp3');
      const noisyTailTrimmedMp3 = path.join(tmpDir, 'noisy-clone-tail-trimmed.mp3');
      // 2.0s real loud speech + 0.8s quiet gap + 5.0s hallucinated background chatter on a 4-word line
      await promisify(execFile)(resolveFfmpegBinary(), [
        '-y',
        '-f',
        'lavfi',
        '-i',
        "aevalsrc=0.45*sin(2*PI*420*t)*lt(t\\,2.0)+0.22*sin(2*PI*360*t)*gte(t\\,2.8):s=24000:d=7.8",
        '-b:a',
        '128k',
        '-acodec',
        'libmp3lame',
        noisyTailRawMp3,
      ]);
      await trimSpeechClipAudio({
        inputPath: noisyTailRawMp3,
        outputPath: noisyTailTrimmedMp3,
        speed: 1,
        expectedText: 'স্মার্ট বাজেট তৈরি করুন',
      });
      const trimmedTailDur = await getAudioDurationSec(noisyTailTrimmedMp3);
      assert.ok(
        trimmedTailDur >= 1.8 && trimmedTailDur <= 2.6,
        `Expected hallucinated trailing voice after pause to be trimmed cleanly (~2.1s), got ${trimmedTailDur}s`,
      );

      // Verify vocal-spectrum lip-sync opens mouth during speech (420Hz+1250Hz) and closes during silence
      const lipVoiceMp3 = path.join(tmpDir, 'lip-voice-half.mp3');
      await promisify(execFile)(resolveFfmpegBinary(), [
        '-y',
        '-f',
        'lavfi',
        '-i',
        "aevalsrc=0.25*(sin(2*PI*420*t)+0.6*sin(2*PI*1250*t))*lt(t\\,1.5):s=24000:d=3.0",
        '-q:a',
        '9',
        '-acodec',
        'libmp3lame',
        lipVoiceMp3,
      ]);
      const buckets = await extractSpeechSpeakingBuckets(lipVoiceMp3);
      assert.ok(buckets.length >= 40);
      const activeSpeechOpens = buckets.slice(3, 20).filter(Boolean).length;
      const silentTailOpens = buckets.slice(26, 42).filter(Boolean).length;
      assert.ok(activeSpeechOpens >= 8, `Expected mouth to open during active speech, got ${activeSpeechOpens}`);
      assert.equal(silentTailOpens, 0, 'Expected mouth to remain shut during silence');

      // Verify 3-pose circle presenter rendering (Closed + Half + Full Open with big circular crop)
      const poseLevels = await extractSpeechPoseLevels(lipVoiceMp3);
      assert.ok(poseLevels.some((l) => l === 1 || l === 2));
      assert.equal(poseLevels.slice(26, 42).filter((l) => l !== 0).length, 0);

      const circleMp4 = path.join(tmpDir, 'test-circle-presenter.mp4');
      await renderMotionGraphicsReel({
        scenes: [
          {
            headline: 'সার্কেল টেস্ট',
            narration: 'তিন পোজের বড় সার্কেল প্রেজেন্টার টেস্ট।',
            durationSec: 3,
            imagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-01.png'),
            halfImagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-02.png'),
            talkImagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-01-talk.png'),
            circleFrame: true,
            imageLayout: 'mascot',
          },
        ],
        audioPath: lipVoiceMp3,
        sceneDurationsSec: [3],
        fixedCardDurationSec: 0,
        stageMode: 'character',
        layoutPreset: 'center_bottom',
        outputPath: circleMp4,
        tempDir: tmpDir,
        fastPreset: true,
      });
      const circleStat = await fs.stat(circleMp4);
      assert.ok(circleStat.size > 5000);

      // Verify all 80 built-in Personal Finance & General scenes exist + match Bengali voice lines + render animated scene + FX
      assert.equal(BUILT_IN_FINANCE_SCENES.length, 80);
      for (const fv of BUILT_IN_FINANCE_SCENES) {
        assert.ok(resolveFinanceSceneAssetPath(fv.id), `Missing asset file for ${fv.id}`);
      }
      const rainMatch = matchFinanceSceneForText('বাইরে বৃষ্টি পড়লে ছাতা ও জরুরি সঞ্চয় কাজে লাগে', 0);
      assert.equal(rainMatch.sceneVisualId, 'fin-29');
      assert.equal(rainMatch.visualEffect, 'rain');
      const bankMatch = matchFinanceSceneForText('ব্যাংকে গিয়ে এফডিআর করলে টাকা সুরক্ষিত থাকে', 1);
      assert.ok(['fin-01', 'fin-03'].includes(bankMatch.sceneVisualId));
      const scamMatch = matchFinanceSceneForText('ভুয়া স্ক্যাম ও অনলাইন প্রতারণা থেকে সাবধান', 2);
      assert.equal(scamMatch.sceneVisualId, 'fin-37');
      const aiMatch = matchFinanceSceneForText('এআই ও আধুনিক প্রযুক্তি দিয়ে গ্রোথ', 3);
      assert.equal(aiMatch.sceneVisualId, 'fin-64');
      const salaryMatch = matchFinanceSceneForText('মাসিক বেতন ও স্যালারি আসার সাথে সাথে পরিকল্পনা', 4);
      assert.equal(salaryMatch.sceneVisualId, 'fin-31');

      const comboFxMp4 = path.join(tmpDir, 'test-finance-fx.mp4');
      await renderMotionGraphicsReel({
        scenes: [
          {
            headline: 'বৃষ্টি ও ছাতা',
            narration: 'বাইরে বৃষ্টি পড়লে আগে ছাতা রেডি রাখুন।',
            durationSec: 1.5,
            imagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-01.png'),
            talkImagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-01-talk.png'),
            sceneVisualPath: resolveFinanceSceneAssetPath('fin-29'),
            visualEffect: 'rain',
            imageLayout: 'mascot',
          },
          {
            headline: 'বড় আর্থিক লাভ',
            narration: 'সঠিক সঞ্চয়ে সম্পদ দ্রুত বাড়বে।',
            durationSec: 1.5,
            imagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-01.png'),
            talkImagePath: path.resolve(process.cwd(), 'assets', 'characters', 'human-01-talk.png'),
            sceneVisualPath: resolveFinanceSceneAssetPath('fin-05'),
            visualEffect: 'money_rise',
            imageLayout: 'mascot',
          },
        ],
        audioPath: lipVoiceMp3,
        sceneDurationsSec: [1.5, 1.5],
        fixedCardDurationSec: 0,
        stageMode: 'character',
        layoutPreset: 'corner_middle',
        outputPath: comboFxMp4,
        tempDir: tmpDir,
        fastPreset: true,
      });
      const comboFxStat = await fs.stat(comboFxMp4);
      assert.ok(comboFxStat.size > 5000);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // 8. Verify SUPER_ADMIN-only Dynamic AI Model & Typography Settings API
  const regularForbidden = await apiRequest('/api/v1/admin/settings/ai', {
    cookie: usCookie,
  });
  assert.equal(regularForbidden.status, 403);

  const costForbidden = await apiRequest('/api/v1/admin/costs/summary', {
    cookie: usCookie,
  });
  assert.equal(costForbidden.status, 403);

  const ttsTestForbidden = await apiRequest('/api/v1/admin/tts/test', {
    method: 'POST',
    cookie: usCookie,
    body: { text: 'Test' },
  });
  assert.equal(ttsTestForbidden.status, 403);

  const storageForbidden = await apiRequest('/api/v1/admin/storage/clean-now', {
    method: 'POST',
    cookie: usCookie,
    body: {},
  });
  assert.equal(storageForbidden.status, 403);

  await getDb()
    .collection('user')
    .updateOne({ _id: new ObjectId(usUserId) }, { $set: { platformRole: 'SUPER_ADMIN' } });

  const previousPlatformSettings = await PlatformSettings.findOne({ key: 'ai_models' }).lean();
  await PlatformSettings.deleteMany({});
  invalidateAiPlatformSettingsCache();

  try {
    const getDefaults = await apiRequest<{
      ok: boolean;
      data: {
        settings: {
          source: string;
          imageModels: Array<{ id: string }>;
          textModels: Array<{ id: string }>;
          imagePresets: Array<{
            id: string;
            estimatedCostPerImageUsd: number;
            estimatedCostPerReelUsd: number;
          }>;
          ttsPresets: Array<{ id: string; provider: string }>;
          ttsElevenLabsModelId: string;
          ttsFishAudioModel: string;
        };
      };
    }>('/api/v1/admin/settings/ai', { cookie: usCookie });
    assert.equal(getDefaults.status, 200, getDefaults.rawText);
    assert.equal(getDefaults.json.data.settings.source, 'defaults');
    assert.ok(getDefaults.json.data.settings.imageModels.length >= 3);
    assert.equal(getDefaults.json.data.settings.imagePresets.length, 4);
    assert.deepEqual(
      getDefaults.json.data.settings.imagePresets.map((p) => p.id),
      [
        'bytedance:seedream@5.5',
        'meta:muse@image',
        'openai:gpt-image@2',
        'google:4@3',
      ],
    );
    assert.equal(getDefaults.json.data.settings.ttsPresets.length, 5);
    assert.ok(
      getDefaults.json.data.settings.ttsPresets.some(
        (p) => p.provider === 'fish-audio',
      ),
    );
    assert.ok(
      getDefaults.json.data.settings.ttsPresets.some(
        (p) => p.provider === 'zeotool',
      ),
    );
    assert.equal(
      getDefaults.json.data.settings.ttsFishAudioModel,
      process.env.FISH_AUDIO_MODEL?.trim() || 's2.1-pro',
    );
    assert.equal(
      getDefaults.json.data.settings.ttsElevenLabsModelId,
      process.env.ELEVENLABS_MODEL_ID?.trim() || 'eleven_v3',
    );
    const seedreamPreset = getDefaults.json.data.settings.imagePresets.find(
      (p) => p.id === 'bytedance:seedream@5.5',
    );
    assert.ok(seedreamPreset);
    assert.equal(seedreamPreset.estimatedCostPerImageUsd, 0.02);
    assert.equal(seedreamPreset.estimatedCostPerReelUsd, 0.08);

    // Verify cost summary aggregation for per-Image / per-Reel telemetry
    await PostLog.create([
      {
        userId: usUserId,
        tenantId: usTenantId,
        workspaceId: wsCreate.json.data.workspace.id,
        platform: 'facebook',
        postId: `cost-img-${runTag}`,
        postType: 'Image',
        topic: 'Cost test image',
        status: 'Published',
        scheduledTime: new Date(),
        usedImageModel: 'bytedance:seedream@5.5',
        usedTextModel: 'google/gemini-2.5-flash-lite',
        generationCostUsd: 0.0202,
        costIsEstimated: false,
      },
      {
        userId: usUserId,
        tenantId: usTenantId,
        workspaceId: wsCreate.json.data.workspace.id,
        platform: 'facebook',
        postId: `cost-reel-${runTag}`,
        postType: 'Reel',
        topic: 'Cost test reel',
        status: 'Published',
        scheduledTime: new Date(),
        usedImageModel: 'runware:101@1',
        usedTextModel: 'google/gemini-2.5-flash-lite',
        generationCostUsd: 0.0442,
        costIsEstimated: true,
      },
    ]);

    const costSummary = await apiRequest<{
      ok: boolean;
      data: {
        costs: {
          overall: {
            pricedPosts: number;
            totalSpendUsd: number;
            imageAvgCostUsd: number;
            videoReelsAvgCostUsd: number;
          };
          byImageModel: Array<{ model: string; exactCount: number; estimatedCount: number }>;
        };
      };
    }>('/api/v1/admin/costs/summary?days=30', { cookie: usCookie });
    assert.equal(costSummary.status, 200, costSummary.rawText);
    assert.ok(costSummary.json.data.costs.overall.pricedPosts >= 2);
    assert.ok(costSummary.json.data.costs.overall.totalSpendUsd >= 0.064);
    assert.ok(costSummary.json.data.costs.overall.imageAvgCostUsd > 0);
    assert.ok(costSummary.json.data.costs.overall.videoReelsAvgCostUsd > 0);
    assert.ok(
      costSummary.json.data.costs.byImageModel.some(
        (m) => m.model === 'bytedance:seedream@5.5' && m.exactCount >= 1,
      ),
    );

    const putRes = await apiRequest<{
      ok: boolean;
      data: {
        settings: {
          source: string;
          imageModels: Array<{ id: string; steps?: number; cfgScale?: number; enabled: boolean }>;
          textModels: Array<{ id: string; enabled: boolean }>;
          bengaliOverlayFont: string;
          englishOverlayFont: string;
        };
      };
    }>('/api/v1/admin/settings/ai', {
      method: 'PUT',
      cookie: usCookie,
      body: {
        imageModels: [
          { id: 'runware:101@1', label: 'FLUX Dev Primary', steps: 24, cfgScale: 4, enabled: true },
          { id: 'runware:100@1', label: 'Paused Schnell', steps: 4, cfgScale: 1, enabled: false },
          { id: 'bfl:2@1', label: 'FLUX Pro Fallback', steps: 28, cfgScale: 3.5, enabled: true },
        ],
        textModels: [
          { id: 'openai/gpt-4o-mini', label: 'GPT-4o Mini', enabled: true },
          { id: 'google/gemini-2.5-flash-lite', label: 'Flash Lite', enabled: true },
        ],
        bengaliOverlayFont: 'Mina',
        englishOverlayFont: 'Calibri',
        ttsProvider: 'fish-audio',
        ttsEdgeVoice: 'bn-BD-NabanitaNeural',
        ttsFishAudioVoiceId: 'fish-clone-bd-99',
        ttsFishAudioModel: 's2.1-pro',
        ttsElevenLabsVoiceId: 'bd-custom-voice-123',
        ttsElevenLabsModelId: 'eleven_v3',
      },
    });
    assert.equal(putRes.status, 200, putRes.rawText);
    assert.equal(putRes.json.data.settings.source, 'database');
    assert.equal(putRes.json.data.settings.imageModels.length, 3);

    const activeTts = await getActiveTtsConfig();
    assert.equal(activeTts.ttsProvider, 'fish-audio');
    assert.equal(activeTts.ttsEdgeVoice, 'bn-BD-NabanitaNeural');
    assert.equal(activeTts.ttsFishAudioVoiceId, 'fish-clone-bd-99');
    assert.equal(activeTts.ttsFishAudioModel, 's2.1-pro');
    assert.equal(activeTts.ttsElevenLabsVoiceId, 'bd-custom-voice-123');
    assert.equal(activeTts.ttsElevenLabsModelId, 'eleven_v3');

    // Verify Fish Audio & ElevenLabs REST calls + /api/v1/admin/tts/test via mocked fetch
    const prevFetch = globalThis.fetch;
    const prevFishKey = process.env.FISH_AUDIO_API_KEY;
    const prevElKey = process.env.ELEVENLABS_API_KEY;
    const ttsTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-tts-test-'));
    try {
      process.env.FISH_AUDIO_API_KEY = 'fish-mock-key';
      process.env.ELEVENLABS_API_KEY = 'el-mock-key';
      let capturedFishModel = '';
      let capturedFishRef = '';
      let capturedFishBody: Record<string, unknown> = {};
      let capturedElModel = '';

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr === 'https://api.fish.audio/v1/tts') {
          const headers = new Headers(init?.headers);
          capturedFishModel = headers.get('model') || '';
          const parsedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
          capturedFishBody = parsedBody;
          capturedFishRef = typeof parsedBody.reference_id === 'string' ? parsedBody.reference_id : '';
          return new Response(Buffer.from('mock-fish-mp3'), {
            status: 200,
            headers: { 'Content-Type': 'audio/mpeg' },
          });
        }
        if (urlStr.startsWith('https://api.elevenlabs.io/v1/text-to-speech/')) {
          const parsedBody = JSON.parse(String(init?.body || '{}')) as { model_id?: string };
          capturedElModel = parsedBody.model_id || '';
          return new Response(Buffer.from('mock-el-mp3'), {
            status: 200,
            headers: { 'Content-Type': 'audio/mpeg' },
          });
        }
        if (urlStr === 'https://api.elevenlabs.io/v1/voices') {
        return new Response(
          JSON.stringify({
            voices: [
              {
                voice_id: 'el-bangla-preset-01',
                name: 'Dhaka Studio Male',
                category: 'premade',
                labels: { gender: 'male', accent: 'Bangladeshi', language: 'bn' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('https://api.elevenlabs.io/v1/text-to-speech/')) {
        return new Response(Buffer.from('ID3mock-preview-mp3'), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return prevFetch(input, init);
      }) as typeof fetch;

      const fishTestRes = await apiRequest<{
        ok: boolean;
        data: { provider: string; voice: string; usedFallback: boolean; audioDataUrl: string };
      }>('/api/v1/admin/tts/test', {
        method: 'POST',
        cookie: usCookie,
        body: { text: 'স্বাগতম স্মার্ট ফাইন্যান্সে' },
      });
      assert.equal(fishTestRes.status, 200, fishTestRes.rawText);
      assert.equal(fishTestRes.json.data.provider, 'fish-audio');
      assert.equal(fishTestRes.json.data.voice, 'fish-clone-bd-99');
      assert.equal(fishTestRes.json.data.usedFallback, false);
      assert.ok(fishTestRes.json.data.audioDataUrl.startsWith('data:audio/mpeg;base64,'));
      assert.equal(capturedFishModel, 's2.1-pro');
      assert.equal(capturedFishRef, 'fish-clone-bd-99');
      assert.equal(capturedFishBody.normalize, true);
      assert.equal(capturedFishBody.temperature, 0.4);
      assert.equal(capturedFishBody.top_p, 0.7);
      assert.equal(capturedFishBody.repetition_penalty, 1.1);

      const elRes = await synthesizeSpeech(
        'স্বাগতম স্মার্ট ফাইন্যান্সে',
        path.join(ttsTmpDir, 'el.mp3'),
        { ttsProvider: 'elevenlabs' },
      );
      assert.equal(elRes.provider, 'elevenlabs');
      assert.equal(elRes.voice, 'bd-custom-voice-123');
      assert.equal(capturedElModel, 'eleven_v3');
    } finally {
      globalThis.fetch = prevFetch;
      if (prevFishKey === undefined) delete process.env.FISH_AUDIO_API_KEY;
      else process.env.FISH_AUDIO_API_KEY = prevFishKey;
      if (prevElKey === undefined) delete process.env.ELEVENLABS_API_KEY;
      else process.env.ELEVENLABS_API_KEY = prevElKey;
      await fs.rm(ttsTmpDir, { recursive: true, force: true }).catch(() => undefined);
    }

    const activeImg = await getActiveRunwareModels();
    assert.deepEqual(
      activeImg.map((m) => m.id),
      ['runware:101@1', 'bfl:2@1'],
    );
    assert.equal(activeImg[0]?.steps, 24);
    assert.equal(activeImg[0]?.cfgScale, 4);

    const activeTxt = await getActiveTextModels();
    assert.deepEqual(
      activeTxt.map((m) => m.id),
      ['openai/gpt-4o-mini', 'google/gemini-2.5-flash-lite'],
    );

    const activeFonts = await getActiveOverlayFonts();
    assert.deepEqual(activeFonts, {
      bengaliFont: 'Mina',
      englishFont: 'Calibri',
    });

    // Explicitly clearing bengaliOverlayFont persists '' and enables random Bengali font selection
    const clearFontRes = await apiRequest<{
      ok: boolean;
      data: { settings: { bengaliOverlayFont: string } };
    }>('/api/v1/admin/settings/ai', {
      method: 'PUT',
      cookie: usCookie,
      body: { bengaliOverlayFont: '' },
    });
    assert.equal(clearFontRes.status, 200, clearFontRes.rawText);
    assert.equal(clearFontRes.json.data.settings.bengaliOverlayFont, '');

    const resetRes = await apiRequest<{
      ok: boolean;
      data: { settings: { source: string; bengaliOverlayFont: string } };
    }>('/api/v1/admin/settings/ai', {
      method: 'PUT',
      cookie: usCookie,
      body: { resetToDefaults: true },
    });
    assert.equal(resetRes.status, 200, resetRes.rawText);
    assert.equal(resetRes.json.data.settings.source, 'defaults');
    assert.equal(resetRes.json.data.settings.bengaliOverlayFont, '');

    const pickedFonts = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const sample = await getActiveOverlayFonts();
      assert.ok(
        (RANDOM_BENGALI_OVERLAY_FONTS as readonly string[]).includes(sample.bengaliFont),
        `Unexpected random Bengali font: ${sample.bengaliFont}`,
      );
      assert.notEqual(sample.bengaliFont, 'Hind Siliguri');
      pickedFonts.add(sample.bengaliFont);
    }
    assert.ok(pickedFonts.size >= 2, 'Random Bengali font selector should rotate across multiple fonts');

    // 8b. Verify Media Storage Retention (24h Published Videos / 7d Published Images / 7d Failed)
    const uploadsVideosDir = path.resolve(process.cwd(), 'uploads', 'videos');
    const uploadsImagesDir = path.resolve(process.cwd(), 'uploads', 'images');
    const uploadsVoicesDir = path.resolve(process.cwd(), 'uploads', 'voices');
    await fs.mkdir(uploadsVideosDir, { recursive: true });
    await fs.mkdir(uploadsImagesDir, { recursive: true });
    await fs.mkdir(uploadsVoicesDir, { recursive: true });

    const oldVideoPath = path.join(uploadsVideosDir, `test-reel-old-${runTag}.mp4`);
    const freshVideoPath = path.join(uploadsVideosDir, `test-long-fresh-${runTag}.mp4`);
    const oldImagePath = path.join(uploadsImagesDir, `test-img-old-${runTag}.png`);
    const freshImagePath = path.join(uploadsImagesDir, `test-img-fresh-${runTag}.png`);
    const oldFailPath = path.join(uploadsVideosDir, `test-fail-old-${runTag}.mp4`);
    const oldSchedPath = path.join(uploadsVideosDir, `test-sched-old-${runTag}.mp4`);
    const queuedVideoPath = path.join(uploadsVideosDir, `test-queued-${runTag}.mp4`);
    const protectedVoicePath = path.join(uploadsVoicesDir, `test-voice-${runTag}.mp3`);
    const protectedAvatarPath = path.join(uploadsImagesDir, `test-avatar-${runTag}.png`);

    await Promise.all([
      fs.writeFile(oldVideoPath, Buffer.alloc(2048, 1)),
      fs.writeFile(freshVideoPath, Buffer.alloc(2048, 2)),
      fs.writeFile(oldImagePath, Buffer.alloc(2048, 3)),
      fs.writeFile(freshImagePath, Buffer.alloc(2048, 4)),
      fs.writeFile(oldFailPath, Buffer.alloc(2048, 5)),
      fs.writeFile(oldSchedPath, Buffer.alloc(2048, 6)),
      fs.writeFile(queuedVideoPath, Buffer.alloc(2048, 7)),
      fs.writeFile(protectedVoicePath, Buffer.alloc(2048, 8)),
      fs.writeFile(protectedAvatarPath, Buffer.alloc(2048, 9)),
    ]);

    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;
    const oldVideoDate = new Date(Date.now() - 25 * hourMs);
    const freshVideoDate = new Date(Date.now() - 12 * hourMs);
    const oldImageDate = new Date(Date.now() - 8 * dayMs);
    const freshImageDate = new Date(Date.now() - 3 * dayMs);
    const oldFailDate = new Date(Date.now() - 8 * dayMs);
    const oldSchedDate = new Date(Date.now() - 40 * dayMs);

    try {
      await UserProfile.findOneAndUpdate(
        { userId: usUserId },
        { $set: { avatarUrl: `http://localhost:5000/uploads/images/${path.basename(protectedAvatarPath)}` } },
        { upsert: true },
      );

      const createdPosts = await PostLog.collection.insertMany([
        {
          userId: usUserId,
          tenantId: usTenantId,
          workspaceId: wsCreate.json.data.workspace.id,
          platform: 'facebook',
          postId: `purge-vid-old-${runTag}`,
          postType: 'Reel',
          topic: 'Old published reel (>24h)',
          mediaPath: oldVideoPath,
          mediaUrl: `http://localhost:5000/uploads/videos/${path.basename(oldVideoPath)}`,
          status: 'Published',
          scheduledTime: oldVideoDate,
          createdAt: oldVideoDate,
          updatedAt: oldVideoDate,
        },
        {
          userId: usUserId,
          tenantId: usTenantId,
          workspaceId: wsCreate.json.data.workspace.id,
          platform: 'facebook',
          postId: `purge-vid-fresh-${runTag}`,
          postType: 'Long_Video',
          topic: 'Fresh published long video (<24h)',
          mediaPath: freshVideoPath,
          mediaUrl: `http://localhost:5000/uploads/videos/${path.basename(freshVideoPath)}`,
          status: 'Published',
          scheduledTime: freshVideoDate,
          createdAt: freshVideoDate,
          updatedAt: freshVideoDate,
        },
        {
          userId: usUserId,
          tenantId: usTenantId,
          workspaceId: wsCreate.json.data.workspace.id,
          platform: 'facebook',
          postId: `purge-img-old-${runTag}`,
          postType: 'Image',
          topic: 'Old published social image (>7d)',
          mediaPath: oldImagePath,
          mediaUrl: `http://localhost:5000/uploads/images/${path.basename(oldImagePath)}`,
          status: 'Published',
          scheduledTime: oldImageDate,
          createdAt: oldImageDate,
          updatedAt: oldImageDate,
        },
        {
          userId: usUserId,
          tenantId: usTenantId,
          workspaceId: wsCreate.json.data.workspace.id,
          platform: 'facebook',
          postId: `purge-img-fresh-${runTag}`,
          postType: 'Image',
          topic: 'Fresh published social image (<7d)',
          mediaPath: freshImagePath,
          mediaUrl: `http://localhost:5000/uploads/images/${path.basename(freshImagePath)}`,
          status: 'Published',
          scheduledTime: freshImageDate,
          createdAt: freshImageDate,
          updatedAt: freshImageDate,
        },
        {
          userId: usUserId,
          tenantId: usTenantId,
          workspaceId: wsCreate.json.data.workspace.id,
          platform: 'facebook',
          postId: `purge-fail-old-${runTag}`,
          postType: 'Reel',
          topic: 'Old failed reel (>7d)',
          mediaPath: oldFailPath,
          mediaUrl: `http://localhost:5000/uploads/videos/${path.basename(oldFailPath)}`,
          status: 'Failed',
          scheduledTime: oldFailDate,
          createdAt: oldFailDate,
          updatedAt: oldFailDate,
        },
        {
          userId: usUserId,
          tenantId: usTenantId,
          workspaceId: wsCreate.json.data.workspace.id,
          platform: 'facebook',
          postId: `purge-sched-old-${runTag}`,
          postType: 'Long_Video',
          topic: 'Scheduled long video must stay protected',
          mediaPath: oldSchedPath,
          mediaUrl: `http://localhost:5000/uploads/videos/${path.basename(oldSchedPath)}`,
          status: 'Scheduled',
          scheduledTime: new Date(Date.now() + 30 * dayMs),
          createdAt: oldSchedDate,
          updatedAt: oldSchedDate,
        },
        {
          userId: usUserId,
          tenantId: usTenantId,
          workspaceId: wsCreate.json.data.workspace.id,
          platform: 'facebook',
          postId: `purge-queued-${runTag}`,
          postType: 'Reel',
          topic: 'Queued reel must stay protected',
          mediaPath: queuedVideoPath,
          mediaUrl: `http://localhost:5000/uploads/videos/${path.basename(queuedVideoPath)}`,
          status: 'QUEUED',
          scheduledTime: new Date(Date.now() + 5 * dayMs),
          createdAt: oldSchedDate,
          updatedAt: oldSchedDate,
        },
      ]);
      assert.equal(createdPosts.insertedCount, 7);

      const summaryBefore = await apiRequest<{
        ok: boolean;
        data: {
          storage: {
            policy: {
              publishedVideoRetentionHours: number;
              publishedMediaRetentionDays: number;
              failedMediaRetentionDays: number;
            };
            posts: {
              eligiblePublishedCount: number;
              eligiblePublishedVideoCount: number;
              eligiblePublishedImageCount: number;
              eligibleFailedCount: number;
            };
          };
        };
      }>('/api/v1/admin/storage/summary', { cookie: usCookie });
      assert.equal(summaryBefore.status, 200, summaryBefore.rawText);
      assert.equal(summaryBefore.json.data.storage.policy.publishedVideoRetentionHours, 24);
      assert.equal(summaryBefore.json.data.storage.policy.publishedMediaRetentionDays, 7);
      assert.equal(summaryBefore.json.data.storage.policy.failedMediaRetentionDays, 7);
      assert.ok(summaryBefore.json.data.storage.posts.eligiblePublishedVideoCount >= 1);
      assert.ok(summaryBefore.json.data.storage.posts.eligiblePublishedImageCount >= 1);
      assert.ok(summaryBefore.json.data.storage.posts.eligibleFailedCount >= 1);

      const cleanPolicyRes = await apiRequest<{
        ok: boolean;
        data: {
          cleanup: {
            purgedPublishedPosts: number;
            purgedFailedPosts: number;
            deletedFilesCount: number;
            freedBytes: number;
          };
        };
      }>('/api/v1/admin/storage/clean-now', {
        method: 'POST',
        cookie: usCookie,
        body: { ignoreAgeLimit: false, tenantId: usTenantId },
      });
      assert.equal(cleanPolicyRes.status, 200, cleanPolicyRes.rawText);
      assert.equal(cleanPolicyRes.json.data.cleanup.purgedPublishedPosts, 2);
      assert.equal(cleanPolicyRes.json.data.cleanup.purgedFailedPosts, 1);
      assert.equal(cleanPolicyRes.json.data.cleanup.deletedFilesCount, 3);
      assert.ok(cleanPolicyRes.json.data.cleanup.freedBytes >= 6144);

      // Expired video (>24h), expired image (>7d), and old failed (>7d) are hard-deleted;
      // Fresh video (<24h), fresh image (<7d), Scheduled/Queued, Voice, and Profile Avatar remain intact
      await assert.rejects(() => fs.stat(oldVideoPath));
      await assert.rejects(() => fs.stat(oldImagePath));
      await assert.rejects(() => fs.stat(oldFailPath));
      await fs.stat(freshVideoPath);
      await fs.stat(freshImagePath);
      await fs.stat(oldSchedPath);
      await fs.stat(queuedVideoPath);
      await fs.stat(protectedVoicePath);
      await fs.stat(protectedAvatarPath);

      const purgedOldVidDoc = await PostLog.findOne({ postId: `purge-vid-old-${runTag}` }).lean();
      assert.equal(purgedOldVidDoc?.mediaPath, '');
      assert.equal(purgedOldVidDoc?.mediaUrl, '');
      assert.ok(purgedOldVidDoc?.mediaPurgedAt);

      // Clean Now with ignoreAgeLimit=true purges fresh Published while protecting Scheduled, Queued, Voice & Avatar
      const cleanAllRes = await apiRequest<{ ok: boolean }>('/api/v1/admin/storage/clean-now', {
        method: 'POST',
        cookie: usCookie,
        body: { ignoreAgeLimit: true, tenantId: usTenantId },
      });
      assert.equal(cleanAllRes.status, 200, cleanAllRes.rawText);
      await assert.rejects(() => fs.stat(freshVideoPath));
      await assert.rejects(() => fs.stat(freshImagePath));
      await fs.stat(oldSchedPath);
      await fs.stat(queuedVideoPath);
      await fs.stat(protectedVoicePath);
      await fs.stat(protectedAvatarPath);
    } finally {
      await Promise.all([
        fs.rm(oldVideoPath, { force: true }).catch(() => {}),
        fs.rm(freshVideoPath, { force: true }).catch(() => {}),
        fs.rm(oldImagePath, { force: true }).catch(() => {}),
        fs.rm(freshImagePath, { force: true }).catch(() => {}),
        fs.rm(oldFailPath, { force: true }).catch(() => {}),
        fs.rm(oldSchedPath, { force: true }).catch(() => {}),
        fs.rm(queuedVideoPath, { force: true }).catch(() => {}),
        fs.rm(protectedVoicePath, { force: true }).catch(() => {}),
        fs.rm(protectedAvatarPath, { force: true }).catch(() => {}),
      ]);
    }

    // 9. Verify Mobile Google OAuth deep-link allowlist & single-use exchange
    assert.equal(isAllowedMobileRedirectUri('aifeedhq://auth-callback'), true);
    assert.equal(
      isAllowedMobileRedirectUri('exp://192.168.1.5:8081/--/auth-callback'),
      true,
    );
    assert.equal(isAllowedMobileRedirectUri('http://localhost:8081/'), true);
    assert.equal(isAllowedMobileRedirectUri('https://evil.example.com/steal'), false);

    const invalidRedirectStart = await apiRequest(
      '/api/v1/auth/google/mobile-start?redirect=https%3A%2F%2Fevil.example.com%2Fsteal',
    );
    assert.equal(invalidRedirectStart.status, 400);

    const handoffCode = await storeMobileOauthCode({
      sessionToken: 'sess-mobile-test-123',
      jwtToken: 'jwt-mobile-test-456',
    });
    const firstExchange = await apiRequest<{
      ok: boolean;
      data: { sessionToken: string; jwtToken: string };
    }>('/api/v1/auth/google/mobile-exchange', {
      method: 'POST',
      body: { code: handoffCode },
    });
    assert.equal(firstExchange.status, 200, firstExchange.rawText);
    assert.equal(firstExchange.json.data.sessionToken, 'sess-mobile-test-123');
    assert.equal(firstExchange.json.data.jwtToken, 'jwt-mobile-test-456');

    const replayExchange = await apiRequest('/api/v1/auth/google/mobile-exchange', {
      method: 'POST',
      body: { code: handoffCode },
    });
    assert.equal(replayExchange.status, 401);

    const pollInit = await apiRequest<{ ok: boolean; data: { pollId: string } }>(
      '/api/v1/auth/google/mobile-init',
      { method: 'POST' },
    );
    assert.equal(pollInit.status, 200);
    const pollId = pollInit.json.data.pollId;
    assert.ok(pollId);

    const pollPending = await apiRequest<{
      ok: boolean;
      data: { status: string };
    }>(`/api/v1/auth/google/mobile-poll?pollId=${encodeURIComponent(pollId)}`);
    assert.equal(pollPending.status, 200);
    assert.equal(pollPending.json.data.status, 'pending');

    await completeMobileOauthPollSession(pollId, 'ready-code-789');
    const pollReady = await apiRequest<{
      ok: boolean;
      data: { status: string; code?: string };
    }>(`/api/v1/auth/google/mobile-poll?pollId=${encodeURIComponent(pollId)}`);
    assert.equal(pollReady.status, 200);
    assert.equal(pollReady.json.data.status, 'ready');
    assert.equal(pollReady.json.data.code, 'ready-code-789');
  } finally {
    await restorePlatformSettingsSnapshot(previousPlatformSettings);
  }
});

test('Workspace isolation, channel move/reassign, and white-label brand voice cloning', async () => {
  const email = `${runTag}-ws-voice@example.com`;
  const password = 'StrongPassword#2026!';
  const signUp = await apiRequest<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: { email, password, name: 'Workspace Voice Admin' },
  });
  assert.equal(signUp.status, 200, signUp.rawText);
  const userId = signUp.json.user?.id || '';
  assert.ok(userId);
  createdUserIds.push(userId);

  const cookie = cookieFromSetCookies(signUp.setCookies);
  const me = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie });
  assert.equal(me.status, 200);
  const tenantId = me.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  // Upgrade test tenant subscription to active starter plan (max 3 workspaces)
  await Subscription.findOneAndUpdate(
    { tenantId },
    {
      $set: {
        planCode: 'starter',
        status: 'active',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    },
    { upsert: true },
  );

  // Create Workspace A & Workspace B cleanly isolated
  const wsARes = await apiRequest<{ ok: boolean; data: { workspace: { id: string; name: string } } }>(
    '/api/v1/workspaces',
    {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        name: 'The Wealth Blueprint',
        googleSheetId: 'sheet-wealth-1',
        googleDocBrainId: 'doc-wealth-1',
      },
    },
  );
  assert.equal(wsARes.status, 201, wsARes.rawText);
  const wsAId = wsARes.json.data.workspace.id;

  const wsBRes = await apiRequest<{ ok: boolean; data: { workspace: { id: string; name: string } } }>(
    '/api/v1/workspaces',
    {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        name: 'Surf Thinker',
        googleSheetId: 'sheet-surf-2',
        googleDocBrainId: 'doc-surf-2',
      },
    },
  );
  assert.equal(wsBRes.status, 201, wsBRes.rawText);
  const wsBId = wsBRes.json.data.workspace.id;

  // Connect Facebook channel to Workspace A
  const connectRes = await apiRequest<{
    ok: boolean;
    data: { channel: { id: string; workspaceId: string } };
  }>('/api/v1/channels/connect/facebook', {
    method: 'POST',
    cookie,
    tenantId,
    body: {
      workspaceId: wsAId,
      externalAccountId: `fb-page-${runTag}`,
      displayName: 'Wealth Blueprint FB',
      accessToken: 'meta-token-wealth-123',
      autoPostEnabled: true,
    },
  });
  assert.equal(connectRes.status, 201, connectRes.rawText);
  const channelId = connectRes.json.data.channel.id;
  assert.equal(connectRes.json.data.channel.workspaceId, wsAId);

  // Move / Reassign channel from Workspace A -> Workspace B via PATCH
  const moveRes = await apiRequest<{
    ok: boolean;
    data: { channel: { id: string; workspaceId: string } };
  }>(`/api/v1/channels/${encodeURIComponent(channelId)}`, {
    method: 'PATCH',
    cookie,
    tenantId,
    body: { workspaceId: wsBId },
  });
  assert.equal(moveRes.status, 200, moveRes.rawText);
  assert.equal(moveRes.json.data.channel.workspaceId, wsBId);

  // Verify channel list filters accurately by workspaceId after reassignment
  const listARes = await apiRequest<{
    ok: boolean;
    data: { channels: Array<{ id: string }> };
  }>(`/api/v1/channels?workspaceId=${encodeURIComponent(wsAId)}`, { cookie, tenantId });
  const listBRes = await apiRequest<{
    ok: boolean;
    data: { channels: Array<{ id: string }> };
  }>(`/api/v1/channels?workspaceId=${encodeURIComponent(wsBId)}`, { cookie, tenantId });
  assert.equal(listARes.json.data.channels.length, 0);
  assert.equal(listBRes.json.data.channels.some((c) => c.id === channelId), true);

  // Verify white-label Brand Voice upload (cloned onto active Fish Audio backend) & lazy ElevenLabs switch
  const prevFetch = globalThis.fetch;
  const prevFishKey = process.env.FISH_AUDIO_API_KEY;
  const prevElKey = process.env.ELEVENLABS_API_KEY;
  let uploadedFilePath = '';
  const previousPlatformSettingsForVoice = await PlatformSettings.findOne({ key: 'ai_models' }).lean();

  try {
    process.env.FISH_AUDIO_API_KEY = 'fish-mock-key';
    process.env.ELEVENLABS_API_KEY = 'el-mock-key';
    await PlatformSettings.findOneAndUpdate(
      { key: 'ai_models' },
      { $set: { ttsProvider: 'fish-audio' } },
      { upsert: true },
    );
    invalidateAiPlatformSettingsCache();

    let fishCloneCalled = false;
    let elCloneCalled = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr === 'https://api.fish.audio/model') {
        fishCloneCalled = true;
        assert.ok(init?.body instanceof FormData, 'Fish Audio clone must send FormData');
        return new Response(JSON.stringify({ _id: 'fish-ws-clone-101' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr === 'https://api.elevenlabs.io/v1/voices/add') {
        elCloneCalled = true;
        assert.ok(init?.body instanceof FormData, 'ElevenLabs clone must send FormData');
        return new Response(JSON.stringify({ voice_id: 'el-ws-clone-202' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr === 'https://api.elevenlabs.io/v1/voices') {
        return new Response(
          JSON.stringify({
            voices: [
              {
                voice_id: 'el-bangla-preset-01',
                name: 'Dhaka Studio Male',
                category: 'premade',
                labels: { gender: 'male', accent: 'Bangladeshi', language: 'bn' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('https://api.elevenlabs.io/v1/text-to-speech/')) {
        return new Response(Buffer.from('ID3mock-preview-mp3'), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return prevFetch(input, init);
    }) as typeof fetch;

    const dummyMp3Base64 = Buffer.alloc(2048, 0xaa).toString('base64');
    const uploadVoiceRes = await apiRequest<{
      ok: boolean;
      data: {
        workspace: {
          hasCustomVoice: boolean;
          voiceName: string;
          voiceStatus: string;
          voiceSampleUrl: string;
          voiceMode: string;
          voiceFishAudioId?: string;
          voiceElevenLabsId?: string;
        };
      };
    }>(`/api/v1/workspaces/${encodeURIComponent(wsAId)}/voice`, {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        voiceName: 'Founder Voice Alpha',
        fileName: 'founder.mp3',
        mimeType: 'audio/mpeg',
        audioBase64: `data:audio/mpeg;base64,${dummyMp3Base64}`,
      },
    });
    assert.equal(uploadVoiceRes.status, 200, uploadVoiceRes.rawText);
    assert.equal(fishCloneCalled, true);

    const wsVoiceView = uploadVoiceRes.json.data.workspace;
    assert.equal(wsVoiceView.hasCustomVoice, true);
    assert.equal(wsVoiceView.voiceStatus, 'ready');
    assert.equal(wsVoiceView.voiceName, 'Founder Voice Alpha');
    assert.equal(wsVoiceView.voiceMode, 'cloned_brand');
    assert.ok(
      wsVoiceView.voiceSampleUrl.includes(`/api/v1/workspaces/${encodeURIComponent(wsAId)}/voice/sample`),
      `Expected persistent voice sample URL, got: ${wsVoiceView.voiceSampleUrl}`,
    );

    // Verify the persistent MongoDB-backed audio sample serves 200 + HTTP 206 Range requests
    const samplePath = new URL(wsVoiceView.voiceSampleUrl).pathname + new URL(wsVoiceView.voiceSampleUrl).search;
    const sampleGetRes = await prevFetch(`${baseUrl}${samplePath}`);
    assert.equal(sampleGetRes.status, 200);
    assert.equal(sampleGetRes.headers.get('accept-ranges'), 'bytes');
    assert.ok((sampleGetRes.headers.get('content-type') || '').startsWith('audio/'));
    const sampleBytes = Buffer.from(await sampleGetRes.arrayBuffer());
    assert.ok(sampleBytes.byteLength >= 1024);

    const sampleRangeRes = await prevFetch(`${baseUrl}${samplePath}`, {
      headers: { Range: 'bytes=0-15' },
    });
    assert.equal(sampleRangeRes.status, 206);
    assert.equal(Buffer.from(await sampleRangeRes.arrayBuffer()).byteLength, 16);

    // White-label privacy assertion: third-party vendor IDs & names must NEVER appear in API JSON
    assert.equal(wsVoiceView.voiceFishAudioId, undefined);
    assert.equal(wsVoiceView.voiceElevenLabsId, undefined);
    assert.equal(/fish|elevenlabs/i.test(uploadVoiceRes.rawText), false);

    // Track local uploaded sample file for cleanup
    const markerIdx = wsVoiceView.voiceSampleUrl.indexOf('/uploads/voices/');
    if (markerIdx !== -1) {
      const fname = path.basename(
        wsVoiceView.voiceSampleUrl.slice(markerIdx + '/uploads/voices/'.length),
      );
      uploadedFilePath = path.resolve(process.cwd(), 'uploads', 'voices', fname);
    }

    // Verify resolveWorkspaceVoiceOverride skips non-audio post types ('Image', 'Text') immediately
    const wsDocAfterFish = await WorkspaceConfig.findById(wsAId);
    assert.equal(await resolveWorkspaceVoiceOverride(wsDocAfterFish, 'Image'), undefined);
    assert.equal(await resolveWorkspaceVoiceOverride(wsDocAfterFish, 'Text'), undefined);

    const fishOverride = await resolveWorkspaceVoiceOverride(wsDocAfterFish, 'Reel');
    assert.deepEqual(fishOverride, {
      ttsProvider: 'fish-audio',
      ttsFishAudioVoiceId: 'fish-ws-clone-101',
    });

    // Now simulate Super Admin switching TTS provider to ElevenLabs; non-audio 'Image' must NOT trigger clone!
    await PlatformSettings.findOneAndUpdate(
      { key: 'ai_models' },
      { $set: { ttsProvider: 'elevenlabs' } },
      { upsert: true },
    );
    invalidateAiPlatformSettingsCache();

    assert.equal(await resolveWorkspaceVoiceOverride(wsDocAfterFish, 'Image'), undefined);
    assert.equal(elCloneCalled, false, 'Image posts must never trigger voice cloning');

    const elOverride = await resolveWorkspaceVoiceOverride(wsDocAfterFish, 'Reel');
    assert.equal(elCloneCalled, true, 'Switching admin provider must lazily clone stored sample for Reel');
    assert.deepEqual(elOverride, {
      ttsProvider: 'elevenlabs',
      ttsElevenLabsVoiceId: 'el-ws-clone-202',
    });

    // Verify customer white-labeled voice catalog + non-destructive voiceMode switching + live preview
    const catalogRes = await apiRequest<{
      ok: boolean;
      data: {
        engineLabel: string;
        supportsCustomCloning: boolean;
        voices: Array<{ id: string; name: string; isDefault: boolean }>;
      };
    }>('/api/v1/workspaces/voice-catalog', { cookie, tenantId });
    assert.equal(catalogRes.status, 200, catalogRes.rawText);
    assert.equal(catalogRes.json.data.supportsCustomCloning, true);
    assert.equal(/fish|elevenlabs|zeotool/i.test(catalogRes.rawText), false);
    assert.ok(catalogRes.json.data.voices.some((v) => v.id === 'el-bangla-preset-01'));

    const presetSwitchRes = await apiRequest<{
      ok: boolean;
      data: { workspace: { voiceMode: string; selectedPlatformVoiceId: string; hasCustomVoice: boolean } };
    }>(`/api/v1/workspaces/${encodeURIComponent(wsAId)}`, {
      method: 'PUT',
      cookie,
      tenantId,
      body: {
        voiceMode: 'catalog_preset',
        selectedPlatformVoiceId: 'el-bangla-preset-01',
        selectedPlatformVoiceName: 'Dhaka Studio Male',
      },
    });
    assert.equal(presetSwitchRes.status, 200, presetSwitchRes.rawText);
    assert.equal(presetSwitchRes.json.data.workspace.voiceMode, 'catalog_preset');
    assert.equal(presetSwitchRes.json.data.workspace.hasCustomVoice, true);

    const wsDocPreset = await WorkspaceConfig.findById(wsAId);
    assert.deepEqual(await resolveWorkspaceVoiceOverride(wsDocPreset, 'Reel'), {
      ttsProvider: 'elevenlabs',
      ttsElevenLabsVoiceId: 'el-bangla-preset-01',
    });

    const previewRes = await apiRequest<{
      ok: boolean;
      data: { audioBase64: string; engineLabel: string };
    }>(`/api/v1/workspaces/${encodeURIComponent(wsAId)}/voice/preview`, {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        voiceMode: 'catalog_preset',
        selectedPlatformVoiceId: 'el-bangla-preset-01',
        text: 'টেস্ট ভয়েস প্রিভিউ',
      },
    });
    assert.equal(previewRes.status, 200, previewRes.rawText);
    assert.ok(previewRes.json.data.audioBase64.startsWith('data:audio/mpeg;base64,'));
    assert.equal(previewRes.json.data.engineLabel, 'AIFeedHQ Neural');

    // Non-destructive switch back to platform_default keeps custom voice intact
    const defaultSwitchRes = await apiRequest<{
      ok: boolean;
      data: { workspace: { voiceMode: string; hasCustomVoice: boolean } };
    }>(`/api/v1/workspaces/${encodeURIComponent(wsAId)}`, {
      method: 'PUT',
      cookie,
      tenantId,
      body: { voiceMode: 'platform_default' },
    });
    assert.equal(defaultSwitchRes.status, 200, defaultSwitchRes.rawText);
    assert.equal(defaultSwitchRes.json.data.workspace.voiceMode, 'platform_default');
    assert.equal(defaultSwitchRes.json.data.workspace.hasCustomVoice, true);
    const wsDocDefault = await WorkspaceConfig.findById(wsAId);
    assert.equal(await resolveWorkspaceVoiceOverride(wsDocDefault, 'Reel'), undefined);

    // Remove brand voice cleanly
    const delVoiceRes = await apiRequest<{
      ok: boolean;
      data: { workspace: { hasCustomVoice: boolean; voiceStatus: string; voiceSampleUrl: string; voiceMode: string } };
    }>(`/api/v1/workspaces/${encodeURIComponent(wsAId)}/voice`, {
      method: 'DELETE',
      cookie,
      tenantId,
    });
    assert.equal(delVoiceRes.status, 200, delVoiceRes.rawText);
    assert.equal(delVoiceRes.json.data.workspace.hasCustomVoice, false);
    assert.equal(delVoiceRes.json.data.workspace.voiceStatus, 'none');
    assert.equal(delVoiceRes.json.data.workspace.voiceSampleUrl, '');
    assert.equal(delVoiceRes.json.data.workspace.voiceMode, 'platform_default');

    // After deletion, the persistent sample endpoint must return 404
    const deletedSampleRes = await prevFetch(`${baseUrl}${samplePath}`);
    assert.equal(deletedSampleRes.status, 404);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevFishKey === undefined) delete process.env.FISH_AUDIO_API_KEY;
    else process.env.FISH_AUDIO_API_KEY = prevFishKey;
    if (prevElKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = prevElKey;
    await restorePlatformSettingsSnapshot(previousPlatformSettingsForVoice);
    if (uploadedFilePath) {
      await fs.rm(uploadedFilePath, { force: true }).catch(() => {});
    }
  }
});

test('Dual-mode In-App AI Brain, Google URL ID extraction, AI Topic Suggestions, and Bulk In-App Scheduler', async () => {
  const email = `${runTag}-inapp@example.com`;
  const password = 'StrongPassword#2026!';
  const signUp = await apiRequest<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: { email, password, name: 'No-Code User' },
  });
  assert.equal(signUp.status, 200, signUp.rawText);
  const userId = signUp.json.user?.id || '';
  assert.ok(userId);
  createdUserIds.push(userId);

  const cookie = cookieFromSetCookies(signUp.setCookies);
  const me = await apiRequest<{ ok: boolean; data: { tenants: Array<{ id: string }> } }>(
    '/api/v1/me',
    { cookie },
  );
  assert.equal(me.status, 200);
  const tenantId = me.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  // Create workspace using In-App AI Brain + full Google Sheet URL (auto-extracted ID)
  const wsCreate = await apiRequest<{
    ok: boolean;
    data: {
      workspace: {
        id: string;
        aiBrainSource: string;
        aiBrainText: string;
        googleSheetId: string;
        googleDocBrainId: string;
      };
    };
  }>('/api/v1/workspaces', {
    method: 'POST',
    cookie,
    tenantId,
    body: {
      name: 'Simple Finance Page',
      googleSheetId: 'https://docs.google.com/spreadsheets/d/1ISjzlHxJinchGxaz41xdY4mmftMvFZIewoJlS_w3xOI/edit?gid=0#gid=0',
      googleDocBrainId: 'https://docs.google.com/document/d/1G4ltiJ0hdOvIksfRTTf_6y8FMzrDXbocUWSJwfZ7B7o/edit',
      aiBrainSource: 'in_app',
      aiBrainText: '# Simple Finance AI Brain\nWrite warm Bangladeshi personal finance tips.',
    },
  });
  assert.equal(wsCreate.status, 201, wsCreate.rawText);
  const ws = wsCreate.json.data.workspace;
  assert.equal(ws.aiBrainSource, 'in_app');
  assert.equal(ws.googleSheetId, '1ISjzlHxJinchGxaz41xdY4mmftMvFZIewoJlS_w3xOI');
  assert.equal(ws.googleDocBrainId, '1G4ltiJ0hdOvIksfRTTf_6y8FMzrDXbocUWSJwfZ7B7o');

  // Verify /api/v1/brain and /api/v1/brain/refresh resolve the In-App AI Brain directly
  const brainRes = await apiRequest<{
    ok: boolean;
    data: { brain: { source: string; content: string } };
  }>(`/api/v1/brain?workspaceId=${encodeURIComponent(ws.id)}`, { cookie, tenantId });
  assert.equal(brainRes.status, 200, brainRes.rawText);
  assert.equal(brainRes.json.data.brain.source, 'in_app');
  assert.ok(brainRes.json.data.brain.content.includes('Simple Finance AI Brain'));

  // Connect two channels (Facebook & Instagram) to verify multi-channel bulk scheduling
  const [fbCh, igCh] = await Promise.all([
    apiRequest<{ ok: boolean; data: { channel: { id: string } } }>(
      '/api/v1/channels/connect/facebook',
      {
        method: 'POST',
        cookie,
        tenantId,
        body: {
          workspaceId: ws.id,
          externalAccountId: `fb-brain-${runTag}`,
          displayName: 'Simple Finance FB',
          accessToken: 'fb-tok-test',
          autoPostEnabled: true,
        },
      },
    ),
    apiRequest<{ ok: boolean; data: { channel: { id: string } } }>(
      '/api/v1/channels/connect/instagram',
      {
        method: 'POST',
        cookie,
        tenantId,
        body: {
          workspaceId: ws.id,
          externalAccountId: `ig-brain-${runTag}`,
          displayName: 'Simple Finance IG',
          accessToken: 'ig-tok-test',
          autoPostEnabled: true,
        },
      },
    ),
  ]);
  assert.equal(fbCh.status, 201, fbCh.rawText);
  assert.equal(igCh.status, 201, igCh.rawText);
  const fbChId = fbCh.json.data.channel.id;
  const igChId = igCh.json.data.channel.id;

  // Mock LLM completion endpoint for AI Brain Draft + Topic Suggestions
  const prevFetch = globalThis.fetch;
  const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const prevAiProvider = process.env.AI_TEXT_PROVIDER;
  const prevRunwareKey = process.env.RUNWARE_API_KEY;
  const prevZeoToolKey = process.env.ZEOTOOL_API_KEY;
  let uploadedStudioMediaPath = '';
  const capturedRunwarePayloads: Array<Record<string, unknown>> = [];
  try {
    process.env.AI_TEXT_PROVIDER = 'openrouter';
    process.env.OPENROUTER_API_KEY = 'or-mock-key';
    process.env.RUNWARE_API_KEY = 'rw-mock-studio-key';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr === 'https://openrouter.ai/api/v1/chat/completions') {
        const bodyText = String(init?.body || '');
        const isTopicCall = bodyText.includes('Allowed postType values');
        const isMotionGenerateCall = bodyText.includes('Motion Graphics explainer Reel');
        const isMotionSyncCall =
          !isMotionGenerateCall && bodyText.includes('Voiceover_Script:') && bodyText.includes('metricValue');
        const isReelVoiceCall = bodyText.includes('short vertical Reel');
        const isReelSlidesCall =
          !isMotionSyncCall && bodyText.includes('Voiceover_Script:');
        const isPostPlanCall = bodyText.includes('Post_Topic:');
        const mockContent = isTopicCall
          ? JSON.stringify({
              items: [
                { postType: 'Text', topic: 'Salary day 50/30/20 rule' },
                { postType: 'Image', topic: 'Emergency fund vs credit card' },
              ],
            })
          : isMotionGenerateCall
            ? JSON.stringify({
                caption: 'মোশন গ্রাফিক্স বাজেট গাইড #FinanceBD',
                voiceoverScript: 'প্রথমত আয়ের অর্ধেক প্রয়োজনে ব্যয় করুন। দ্বিতীয়ত বিশ শতাংশ সঞ্চয়ে রাখুন।',
                scenes: [
                  {
                    badge: 'ধাপ ০১',
                    metricValue: '50%',
                    headline: 'প্রয়োজনীয় ব্যয়ের সীমা',
                    subtext: 'মাসিক জরুরি খরচের হিসাব রাখুন',
                    narration: 'প্রথমত আয়ের অর্ধেক প্রয়োজনে ব্যয় করুন।',
                    durationSec: 5,
                  },
                  {
                    badge: 'ধাপ ০২',
                    metricValue: '20%',
                    headline: 'নিয়মিত সঞ্চয় অভ্যাস',
                    subtext: 'জরুরি ফান্ড গড়ে তুলুন',
                    narration: 'দ্বিতীয়ত বিশ শতাংশ সঞ্চয়ে রাখুন।',
                    durationSec: 5,
                  },
                ],
              })
            : isMotionSyncCall
              ? JSON.stringify({
                  scenes: [
                    {
                      badge: 'ধাপ ০১',
                      metricValue: '50%',
                      headline: 'প্রয়োজনীয় ব্যয়ের সীমা',
                      subtext: 'মাসিক জরুরি খরচের হিসাব রাখুন',
                      narration: 'প্রথমত আয়ের অর্ধেক প্রয়োজনে ব্যয় করুন।',
                      durationSec: 5,
                    },
                    {
                      badge: 'ধাপ ০২',
                      metricValue: '20%',
                      headline: 'নিয়মিত সঞ্চয় অভ্যাস',
                      subtext: 'জরুরি ফান্ড গড়ে তুলুন',
                      narration: 'দ্বিতীয়ত বিশ শতাংশ সঞ্চয়ে রাখুন।',
                      durationSec: 5,
                    },
                  ],
                })
              : isReelVoiceCall
            ? JSON.stringify({
                caption: 'স্মার্ট বাজেটের সহজ কৌশল #FinanceBD',
                voiceoverScript: 'প্রথমত আপনার আয় ভাগ করুন। দ্বিতীয়ত জরুরি তহবিল গড়ুন।',
                scenes: [
                  {
                    narration: 'প্রথমত আপনার আয় ভাগ করুন।',
                    visualPrompt: 'Man organizing notebook and calculator on oak desk, vertical 9:16, no text',
                    durationSec: 5,
                  },
                  {
                    narration: 'দ্বিতীয়ত জরুরি তহবিল গড়ুন।',
                    visualPrompt: 'Clear glass coin jar filled with gold savings coins in soft morning light, vertical 9:16, no text',
                    durationSec: 6,
                  },
                ],
              })
            : isReelSlidesCall
              ? JSON.stringify({
                  scenes: [
                    {
                      narration: 'প্রথমত আপনার আয় ভাগ করুন।',
                      visualPrompt: 'Man organizing notebook and calculator on oak desk, vertical 9:16, no text',
                      durationSec: 5,
                    },
                    {
                      narration: 'দ্বিতীয়ত জরুরি তহবিল গড়ুন।',
                      visualPrompt: 'Clear glass coin jar filled with gold savings coins in soft morning light, vertical 9:16, no text',
                      durationSec: 6,
                    },
                  ],
                })
              : isPostPlanCall
                ? JSON.stringify({
                    caption: '**স্মার্ট বাজেট শিরোনাম**\\n\\n* **সুবিধা:**\\nবিস্তারিত আলোচনা...\\n\\n#Budgeting',
                    headline: 'বাজেট করার সহজ নিয়ম',
                    imagePrompt: 'Warm editorial workspace with coffee and notebook, no text',
                  })
                : '# Generated AI Brain\n1. Brand Identity: Simple Finance\n2. Audience: Young earners';
        return new Response(
          JSON.stringify({ choices: [{ message: { content: mockContent } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr === 'https://api.runware.ai/v1') {
        const reqArr = JSON.parse(String(init?.body || '[]')) as Array<Record<string, unknown>>;
        if (reqArr[0]) capturedRunwarePayloads.push(reqArr[0]);
        return new Response(
          JSON.stringify({
            data: [{ imageURL: 'https://cdn.runware.mock/studio-draft.png', cost: 0.02 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr === 'https://cdn.runware.mock/studio-draft.png') {
        return new Response(Buffer.from('mock-studio-base-png', 'utf8'), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      if (urlStr.startsWith('https://graph.facebook.com/') && urlStr.includes('/feed')) {
        return new Response(JSON.stringify({ id: 'fb_instant_text_123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.startsWith('https://graph.facebook.com/') && urlStr.includes('/photos')) {
        return new Response(JSON.stringify({ id: 'fb_photo_123', post_id: 'fb_instant_img_456' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr === 'https://api.elevenlabs.io/v1/voices') {
        return new Response(
          JSON.stringify({
            voices: [
              {
                voice_id: 'el-bangla-preset-01',
                name: 'Dhaka Studio Male',
                category: 'premade',
                labels: { gender: 'male', accent: 'Bangladeshi', language: 'bn' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('https://api.elevenlabs.io/v1/text-to-speech/')) {
        return new Response(Buffer.from('ID3mock-preview-mp3'), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return prevFetch(input, init);
    }) as typeof fetch;

    const brainDraftRes = await apiRequest<{
      ok: boolean;
      data: { draft: string; provider: string };
    }>('/api/v1/workspaces/brain/generate', {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        brandName: 'Simple Finance',
        audience: 'Bangladeshi salaried professionals',
        topics: 'Saving, budgeting, safe investing',
        languageTone: 'Friendly Bengali',
      },
    });
    assert.equal(brainDraftRes.status, 200, brainDraftRes.rawText);
    assert.ok(brainDraftRes.json.data.draft.includes('Generated AI Brain'));

    const suggestRes = await apiRequest<{
      ok: boolean;
      data: { items: Array<{ postType: string; topic: string }> };
    }>('/api/v1/posts/suggest-topics', {
      method: 'POST',
      cookie,
      tenantId,
      body: { workspaceId: ws.id, count: 2 },
    });
    assert.equal(suggestRes.status, 200, suggestRes.rawText);
    assert.equal(suggestRes.json.data.items.length, 2);
    assert.equal(suggestRes.json.data.items[0]?.postType, 'Text');

    // Generate editable Text preview WITHOUT queuing/inserting a PostLog or leaking model/provider
    const cleanedSample = sanitizeSocialPlainText(
      '### **১. আয়কর কেন দেবেন?**\\n\\n* **প্রয়োজনীয় কাগজপত্র:** বিস্তারিত',
    );
    assert.equal(cleanedSample, '১. আয়কর কেন দেবেন?\n\n• প্রয়োজনীয় কাগজপত্র: বিস্তারিত');

    const previewRes = await apiRequest<{
      ok: boolean;
      data: { preview: Record<string, unknown> & { postType: string; topic: string; caption: string } };
    }>('/api/v1/posts/generate-preview', {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        workspaceId: ws.id,
        postType: 'Text',
        topic: 'Preview only topic check',
      },
    });
    assert.equal(previewRes.status, 200, previewRes.rawText);
    assert.equal(previewRes.json.data.preview.postType, 'Text');
    assert.equal('provider' in previewRes.json.data.preview, false);
    assert.equal('model' in previewRes.json.data.preview, false);
    assert.ok(previewRes.json.data.preview.caption.includes('স্মার্ট বাজেট শিরোনাম'));
    assert.ok(previewRes.json.data.preview.caption.includes('• সুবিধা:'));
    assert.equal(previewRes.json.data.preview.caption.includes('**'), false);
    assert.equal(previewRes.json.data.preview.caption.includes('\\n'), false);
    const previewLogsCount = await PostLog.countDocuments({
      workspaceId: ws.id,
      topic: 'Preview only topic check',
    });
    assert.equal(previewLogsCount, 0, 'generate-preview must not queue or persist a PostLog');

    // Publish user-edited Text draft immediately (publishNow: true) preserving exact edited caption
    const editedCaption = 'চূড়ান্ত শিরোনাম\n\nইউজার কর্তৃক এডিট করা টেক্সট।\n\n#FinanceBD';
    const instantRes = await apiRequest<{
      ok: boolean;
      data: {
        job: Record<string, unknown> & { status: string; fbPostId: string; generatedContent: string };
      };
    }>('/api/v1/posts/schedule', {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        workspaceId: ws.id,
        channelIds: [fbChId],
        postType: 'Text',
        topic: 'Edited instant publish topic',
        caption: editedCaption,
        publishNow: true,
      },
    });
    assert.equal(instantRes.status, 201, instantRes.rawText);
    assert.equal(instantRes.json.data.job.status, 'Published');
    assert.equal(instantRes.json.data.job.fbPostId, 'fb_instant_text_123');
    assert.equal(instantRes.json.data.job.generatedContent, editedCaption);
    assert.equal('generationCostUsd' in instantRes.json.data.job, false);
    assert.equal('usedTextModel' in instantRes.json.data.job, false);

    // Client GET /api/v1/logs/posts must strip internal model & cost telemetry
    const clientLogsRes = await apiRequest<{
      ok: boolean;
      data: { logs: Array<Record<string, unknown>> };
    }>(`/api/v1/logs/posts?workspaceId=${encodeURIComponent(ws.id)}`, {
      cookie,
      tenantId,
    });
    assert.equal(clientLogsRes.status, 200, clientLogsRes.rawText);
    assert.ok(clientLogsRes.json.data.logs.length >= 1);
    for (const logItem of clientLogsRes.json.data.logs) {
      assert.equal('usedTextModel' in logItem, false);
      assert.equal('usedImageModel' in logItem, false);
      assert.equal('generationCostUsd' in logItem, false);
      assert.equal('costIsEstimated' in logItem, false);
    }

    // Seed test credits for preview generation checks
    const { grantPoolCredits } = await import('../modules/billing/credit.service.js');
    await grantPoolCredits({
      tenantId,
      userId,
      pool: 'topup',
      type: 'admin_adjust',
      action: 'test_seed',
      amount: 10,
      idempotencyKey: `test-seed-preview-${runTag}`,
      description: 'Test seed credits for image/reel preview checks',
    });

    // Generate Runware Image draft preview without persisting a PostLog
    const imgPreviewRes = await apiRequest<{
      ok: boolean;
      data: {
        preview: Record<string, unknown> & {
          postType: string;
          topic: string;
          caption: string;
          headline: string;
          aspectRatio: string;
          imagePrompt?: string;
          imageDataUrl: string;
        };
      };
    }>('/api/v1/posts/generate-preview', {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        workspaceId: ws.id,
        postType: 'Image',
        topic: 'Image studio test topic',
        instructions: 'Warm desk setting with golden morning light',
        visualStyle: 'Bold & Graphic',
        colorMood: 'vibrant',
        headlineMode: 'clean',
        referenceImages: ['data:image/jpeg;base64,bW9ja3JlZg=='],
        aspectRatio: '1:1',
      },
    });
    assert.equal(imgPreviewRes.status, 200, imgPreviewRes.rawText);
    assert.equal(imgPreviewRes.json.data.preview.postType, 'Image');
    assert.equal(imgPreviewRes.json.data.preview.aspectRatio, '1:1');
    assert.equal(imgPreviewRes.json.data.preview.headline, 'বাজেট করার সহজ নিয়ম');
    assert.ok(imgPreviewRes.json.data.preview.imagePrompt?.includes('vibrant energetic colors'));
    assert.ok(imgPreviewRes.json.data.preview.imageDataUrl.startsWith('data:image/png;base64,'));
    assert.deepEqual(
      (
        capturedRunwarePayloads[capturedRunwarePayloads.length - 1]?.inputs as
          | { referenceImages?: string[] }
          | undefined
      )?.referenceImages,
      ['data:image/jpeg;base64,bW9ja3JlZg=='],
    );
    assert.equal('provider' in imgPreviewRes.json.data.preview, false);
    assert.equal('model' in imgPreviewRes.json.data.preview, false);

    // Upload finalized edited studio image and publish immediately
    const uploadRes = await apiRequest<{
      ok: boolean;
      data: { mediaUrl: string; mediaPath: string };
    }>('/api/v1/posts/media/upload', {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        workspaceId: ws.id,
        postType: 'Image',
        dataUrl: imgPreviewRes.json.data.preview.imageDataUrl,
      },
    });
    assert.equal(uploadRes.status, 201, uploadRes.rawText);
    assert.ok(uploadRes.json.data.mediaUrl);
    uploadedStudioMediaPath = uploadRes.json.data.mediaPath || '';

    const instantImgRes = await apiRequest<{
      ok: boolean;
      data: {
        job: Record<string, unknown> & { status: string; fbPostId: string; mediaUrl: string };
      };
    }>('/api/v1/posts/schedule', {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        workspaceId: ws.id,
        channelIds: [fbChId],
        postType: 'Image',
        topic: 'Edited studio image publish topic',
        caption: 'ফাইনাল এডিটেড ইমেজ ক্যাপশন',
        mediaUrl: uploadRes.json.data.mediaUrl,
        mediaPath: uploadRes.json.data.mediaPath,
        publishNow: true,
      },
    });
    assert.equal(instantImgRes.status, 201, instantImgRes.rawText);
    assert.equal(instantImgRes.json.data.job.status, 'Published');
    assert.equal(instantImgRes.json.data.job.fbPostId, 'fb_instant_img_456');

    // Reel Studio Step 1 defaults directly to Motion Graphics Character Reel -> audio upload -> motion scene sync
    const audioUploadRes = await apiRequest<{
      ok: boolean;
      data: { mediaUrl: string; mediaPath: string };
    }>('/api/v1/posts/reel/audio/upload', {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        workspaceId: ws.id,
        dataUrl: `data:audio/mpeg;base64,${Buffer.from('ID3mockmp3').toString('base64')}`,
      },
    });
    assert.equal(audioUploadRes.status, 201, audioUploadRes.rawText);
    assert.ok(audioUploadRes.json.data.mediaUrl.includes('/uploads/audios/'));
    if (audioUploadRes.json.data.mediaPath && !audioUploadRes.json.data.mediaPath.startsWith('r2:')) {
      await fs.rm(audioUploadRes.json.data.mediaPath, { force: true }).catch(() => undefined);
    }

    // Motion Graphics Reel mode (default for Reel without needing reelMode flag): preview + re-sync cards endpoint
    const motionPreviewRes = await apiRequest<{
      ok: boolean;
      data: {
        preview: {
          postType: string;
          reelMode?: string;
          voiceoverScript?: string;
          motionScenes?: Array<{
            badge: string;
            headline: string;
            subtext: string;
            metricValue?: string;
            narration: string;
            durationSec: number;
          }>;
        };
      };
    }>('/api/v1/posts/generate-preview', {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        workspaceId: ws.id,
        postType: 'Reel',
        topic: 'Smart 50/30/20 motion graphics explainer',
      },
    });
    assert.equal(motionPreviewRes.status, 200, motionPreviewRes.rawText);
    assert.equal(motionPreviewRes.json.data.preview.reelMode, 'motion');
    assert.equal(motionPreviewRes.json.data.preview.motionScenes?.length, 2);
    assert.equal(motionPreviewRes.json.data.preview.motionScenes?.[0]?.metricValue, '50%');

    const motionSyncRes = await apiRequest<{
      ok: boolean;
      data: {
        motionScenes: Array<{
          badge: string;
          headline: string;
          subtext: string;
          metricValue?: string;
          narration: string;
          durationSec: number;
        }>;
      };
    }>('/api/v1/posts/reel/motion-scripts', {
      method: 'POST',
      cookie,
      tenantId,
      body: {
        workspaceId: ws.id,
        topic: 'Smart 50/30/20 motion graphics explainer',
        voiceoverScript: motionPreviewRes.json.data.preview.voiceoverScript,
        sceneCount: 2,
      },
    });
    assert.equal(motionSyncRes.status, 200, motionSyncRes.rawText);
    assert.equal(motionSyncRes.json.data.motionScenes.length, 2);

    const voicePreviewInvalid = await apiRequest('/api/v1/posts/reel/voice-preview', {
      method: 'POST',
      cookie,
      tenantId,
      body: { workspaceId: ws.id, voiceoverScript: '', scenes: [] },
    });
    assert.equal(voicePreviewInvalid.status, 400);
  } finally {
    globalThis.fetch = prevFetch;
    if (uploadedStudioMediaPath) {
      await fs.rm(uploadedStudioMediaPath, { force: true }).catch(() => undefined);
    }
    if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
    if (prevAiProvider === undefined) delete process.env.AI_TEXT_PROVIDER;
    else process.env.AI_TEXT_PROVIDER = prevAiProvider;
    if (prevRunwareKey === undefined) delete process.env.RUNWARE_API_KEY;
    else process.env.RUNWARE_API_KEY = prevRunwareKey;
  }

  // Bulk schedule 2 items across 2 channels (= 4 QUEUED jobs)
  const bulkRes = await apiRequest<{
    ok: boolean;
    data: { count: number; jobs: Array<{ _id: string; topic: string; status: string }> };
  }>('/api/v1/posts/schedule/bulk', {
    method: 'POST',
    cookie,
    tenantId,
    body: {
      workspaceId: ws.id,
      channelIds: [fbChId, igChId],
      items: [
        { postType: 'Image', topic: 'Budgeting rule #1', scheduledTime: new Date(Date.now() + 3600_000).toISOString() },
        { postType: 'Reel', topic: 'Emergency fund tip #2', scheduledTime: new Date(Date.now() + 7200_000).toISOString() },
      ],
    },
  });
  assert.equal(bulkRes.status, 201, bulkRes.rawText);
  assert.equal(bulkRes.json.data.count, 4);

  const firstJobId = bulkRes.json.data.jobs[0]._id;

  // Edit a QUEUED job
  const editRes = await apiRequest<{
    ok: boolean;
    data: { job: { topic: string; postType: string } };
  }>(`/api/v1/posts/${encodeURIComponent(firstJobId)}`, {
    method: 'PATCH',
    cookie,
    tenantId,
    body: { topic: 'Updated Budgeting Rule #1', postType: 'Reel' },
  });
  assert.equal(editRes.status, 200, editRes.rawText);
  assert.equal(editRes.json.data.job.topic, 'Updated Budgeting Rule #1');
  assert.equal(editRes.json.data.job.postType, 'Reel');

  // Cancel / remove a QUEUED job
  const delRes = await apiRequest<{ ok: boolean; data: { deleted: boolean } }>(
    `/api/v1/posts/${encodeURIComponent(firstJobId)}`,
    { method: 'DELETE', cookie, tenantId },
  );
  assert.equal(delRes.status, 200, delRes.rawText);
  assert.equal(delRes.json.data.deleted, true);
  assert.equal(await PostLog.findById(firstJobId), null);
});

test('Admin & Maintenance panel credit grant and influencer promo plan access (SUPER_ADMIN & PLATFORM_OPERATOR)', async () => {
  const influencerEmail = `${runTag}-influencer@example.com`;
  const operatorEmail = `${runTag}-operator@example.com`;
  const superAdminEmail = `${runTag}-superadmin@example.com`;
  const password = 'StrongPassword#2026!';

  const [infSignup, opSignup, saSignup] = await Promise.all([
    apiRequest<{ user?: { id: string } }>('/api/auth/sign-up/email', {
      method: 'POST',
      body: { email: influencerEmail, password, name: 'Influencer User' },
    }),
    apiRequest<{ user?: { id: string } }>('/api/auth/sign-up/email', {
      method: 'POST',
      body: { email: operatorEmail, password, name: 'Maintenance Operator' },
    }),
    apiRequest<{ user?: { id: string } }>('/api/auth/sign-up/email', {
      method: 'POST',
      body: { email: superAdminEmail, password, name: 'Super Admin' },
    }),
  ]);

  assert.equal(infSignup.status, 200);
  assert.equal(opSignup.status, 200);
  assert.equal(saSignup.status, 200);

  const infUserId = infSignup.json.user!.id;
  const opUserId = opSignup.json.user!.id;
  const saUserId = saSignup.json.user!.id;
  createdUserIds.push(infUserId, opUserId, saUserId);

  const infCookie = cookieFromSetCookies(infSignup.setCookies);
  const opCookie = cookieFromSetCookies(opSignup.setCookies);
  const saCookie = cookieFromSetCookies(saSignup.setCookies);

  // Set platform roles directly for operator and superAdmin
  const usersColl = getDb().collection('user');
  for (const [uid, role] of [
    [opUserId, 'PLATFORM_OPERATOR'],
    [saUserId, 'SUPER_ADMIN'],
  ] as const) {
    const cond: Array<Record<string, unknown>> = [{ id: uid }];
    if (ObjectId.isValid(uid)) cond.push({ _id: new ObjectId(uid) });
    await usersColl.updateOne({ $or: cond }, { $set: { platformRole: role } });
  }

  const [infMe, opMe, saMe] = await Promise.all([
    apiRequest<{ ok: boolean; data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
      cookie: infCookie,
    }),
    apiRequest<{ ok: boolean; data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
      cookie: opCookie,
    }),
    apiRequest<{ ok: boolean; data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
      cookie: saCookie,
    }),
  ]);
  const infTenantId = infMe.json.data.tenants[0].id;
  const opTenantId = opMe.json.data.tenants[0].id;
  const saTenantId = saMe.json.data.tenants[0].id;
  createdTenantIds.push(infTenantId, opTenantId, saTenantId);

  // 1. Regular USER cannot call /api/v1/admin/credits/grant (403)
  const forbiddenRes = await apiRequest('/api/v1/admin/credits/grant', {
    method: 'POST',
    cookie: infCookie,
    body: { userEmail: influencerEmail, addPosts: 100 },
  });
  assert.equal(forbiddenRes.status, 403);

  // 2. PLATFORM_OPERATOR (Website Maintenance Panel) grants +100 post credits & +300 reply credits by email
  const opGrantRes = await apiRequest<{
    ok: boolean;
    data: {
      tenant: { id: string };
      usage: {
        postLimit: number;
        replyLimit: number;
        bonusPostCredits: number;
        bonusReplyCredits: number;
      };
    };
  }>('/api/v1/admin/credits/grant', {
    method: 'POST',
    cookie: opCookie,
    body: {
      userEmail: influencerEmail,
      addPosts: 100,
      addReplies: 300,
      note: 'Maintenance support top-up',
    },
  });
  assert.equal(opGrantRes.status, 200, opGrantRes.rawText);
  assert.equal(opGrantRes.json.data.tenant.id, infTenantId);
  assert.equal(opGrantRes.json.data.usage.postLimit, 110);
  assert.equal(opGrantRes.json.data.usage.replyLimit, 330);
  assert.equal(opGrantRes.json.data.usage.bonusPostCredits, 100);
  assert.equal(opGrantRes.json.data.usage.bonusReplyCredits, 300);

  // 3. SUPER_ADMIN grants Growth Promo Plan (60 days) + extra 50 posts — bonus credits stack & preserve!
  const saGrantRes = await apiRequest<{
    ok: boolean;
    data: {
      subscription: { planCode: string; status: string; provider: string };
      usage: {
        postLimit: number;
        replyLimit: number;
        bonusPostCredits: number;
        bonusReplyCredits: number;
      };
    };
  }>(`/api/v1/admin/tenants/${encodeURIComponent(infTenantId)}/credits/grant`, {
    method: 'POST',
    cookie: saCookie,
    body: {
      addPosts: 50,
      promoPlanCode: 'growth',
      promoDurationDays: 60,
      note: 'Influencer VIP 60d Growth Promo',
    },
  });
  assert.equal(saGrantRes.status, 200, saGrantRes.rawText);
  assert.equal(saGrantRes.json.data.subscription.planCode, 'growth');
  assert.equal(saGrantRes.json.data.subscription.status, 'active');
  assert.equal(saGrantRes.json.data.subscription.provider, 'promo');
  // Growth base (250 posts / 1500 replies) + accumulated bonus (150 posts / 300 replies)
  assert.equal(saGrantRes.json.data.usage.postLimit, 400);
  assert.equal(saGrantRes.json.data.usage.replyLimit, 1800);
  assert.equal(saGrantRes.json.data.usage.bonusPostCredits, 150);

  // 4. Both PLATFORM_OPERATOR and SUPER_ADMIN can view /api/v1/admin/credits/grants and billing diagnostics
  const [grantsListRes, diagRes] = await Promise.all([
    apiRequest<{
      ok: boolean;
      data: { grants: Array<{ action: string; actorRole: string; metadata?: Record<string, unknown> }> };
    }>('/api/v1/admin/credits/grants?limit=10', { cookie: opCookie }),
    apiRequest<{
      ok: boolean;
      data: {
        billing?: {
          plan: { code: string };
          subscription: { provider: string };
          usage: { postLimit: number; bonusPostCredits: number };
        };
      };
    }>(`/api/v1/admin/tenants/${encodeURIComponent(infTenantId)}/diagnostics`, {
      cookie: opCookie,
    }),
  ]);
  assert.equal(grantsListRes.status, 200, grantsListRes.rawText);
  assert.ok(grantsListRes.json.data.grants.some((g) => g.action === 'TENANT_CREDITS_GRANTED'));
  assert.equal(diagRes.status, 200, diagRes.rawText);
  assert.equal(diagRes.json.data.billing?.plan.code, 'growth');
  assert.equal(diagRes.json.data.billing?.subscription.provider, 'promo');
  assert.equal(diagRes.json.data.billing?.usage.postLimit, 400);

  // 5. SUPER_ADMIN can read/update Global Image & Global Text AI Brains (Hook + 2-6 Thread Comments) without overwriting client rules
  assert.ok(DEFAULT_GLOBAL_TEXT_BRAIN.includes('followUpComments'));
  assert.ok(DEFAULT_GLOBAL_TEXT_BRAIN.includes('40–95 WORDS MAX'));
  assert.ok(DEFAULT_GLOBAL_IMAGE_BRAIN.includes('HERO SUBJECT & STORYTELLING EMOTION'));
  assert.ok(DEFAULT_GLOBAL_IMAGE_BRAIN.includes('NO UNSOLICITED WOMEN'));
  assert.ok(DEFAULT_GLOBAL_IMAGE_BRAIN.includes('STRICTLY NO PIG OR PIGGY-BANK IMAGERY'));
  assert.ok(!DEFAULT_GLOBAL_IMAGE_BRAIN.includes('84. GLASS BELL-JAR CONTAINMENT'));
  const { selectRotatedGlobalImageBrainSlice } = await import(
    '../modules/content/textGenerator.service.js'
  );
  const directSlice = selectRotatedGlobalImageBrainSlice(DEFAULT_GLOBAL_IMAGE_BRAIN, 'Image');
  assert.equal(directSlice, DEFAULT_GLOBAL_IMAGE_BRAIN);
  assert.equal(/^>>\s+/m.test(directSlice), false);
  const upgradedLegacy = selectRotatedGlobalImageBrainSlice(
    '=== BATCH 1: VISUAL ARCHETYPE LIBRARY (IMAGES #1-#15) ===\n1. OLD',
    'Image',
  );
  assert.equal(upgradedLegacy, DEFAULT_GLOBAL_IMAGE_BRAIN);
  const prevSettingsDoc = await PlatformSettings.findOne({ key: 'ai_models' }).lean();
  const prevFetch = globalThis.fetch;
  const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const prevAiProvider = process.env.AI_TEXT_PROVIDER;
  const prevZeoToolKey = process.env.ZEOTOOL_API_KEY;
  const prevZeoToolBaseUrl = process.env.ZEOTOOL_BASE_URL;

  try {
    const getAiRes = await apiRequest<{
      ok: boolean;
      data: { settings: { globalImageBrain: string } };
    }>('/api/v1/admin/settings/ai', { cookie: saCookie });
    assert.equal(getAiRes.status, 200, getAiRes.rawText);
    assert.equal(typeof getAiRes.json.data.settings.globalImageBrain, 'string');

    // PLATFORM_OPERATOR cannot mutate AI platform settings (403)
    const opAiDeny = await apiRequest('/api/v1/admin/settings/ai', {
      method: 'PUT',
      cookie: opCookie,
      body: { globalImageBrain: 'unauthorized update' },
    });
    assert.equal(opAiDeny.status, 403);

    const customGlobalBrain = 'GLOBAL_VISUAL_TEST_GUIDELINE: Always keep clean studio lighting.';
    const customGlobalTextBrain = 'GLOBAL_TEXT_TEST_GUIDELINE: Start with title, 300+ words, end with hashtags.';
    const putAiRes = await apiRequest<{
      ok: boolean;
      data: { settings: { globalTextBrain: string; globalImageBrain: string } };
    }>('/api/v1/admin/settings/ai', {
      method: 'PUT',
      cookie: saCookie,
      body: {
        globalTextBrain: customGlobalTextBrain,
        globalImageBrain: customGlobalBrain,
      },
    });
    assert.equal(putAiRes.status, 200, putAiRes.rawText);
    assert.equal(putAiRes.json.data.settings.globalTextBrain, customGlobalTextBrain);
    assert.equal(putAiRes.json.data.settings.globalImageBrain, customGlobalBrain);

    // Mock OpenRouter to inspect system prompts passed for Image vs Text
    process.env.OPENROUTER_API_KEY = 'sk-or-test-global-brain';
    process.env.AI_TEXT_PROVIDER = 'openrouter';
    const capturedSystems: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body || '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const sys = parsed.messages?.find((m) => m.role === 'system')?.content || '';
      capturedSystems.push(sys);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  caption: 'Test Caption',
                  headline: 'Test Headline',
                  imagePrompt: 'Minimalist golden coin over matte studio',
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    await generatePostPlan({
      brainContent: 'CLIENT_RULE_FIRST: Use dark emerald corporate identity.',
      postType: 'Image',
      topic: 'Emergency Fund',
    });
    await generatePostPlan({
      brainContent: 'CLIENT_RULE_FIRST: Use dark emerald corporate identity.',
      postType: 'Text',
      topic: 'Emergency Fund',
    });

    assert.equal(capturedSystems.length, 2);
    assert.ok(capturedSystems[0].includes('CLIENT_RULE_FIRST'));
    assert.ok(capturedSystems[0].includes(customGlobalBrain));
    assert.ok(capturedSystems[0].includes('NEVER override any client-specific colors'));
    assert.ok(capturedSystems[0].includes('NO UNSOLICITED WOMEN RULE'));
    assert.ok(capturedSystems[0].includes('STRICTLY NO PIG OR PIGGY-BANK RULE'));
    assert.ok(
      capturedSystems[0].indexOf('CLIENT_RULE_FIRST') <
        capturedSystems[0].indexOf(customGlobalBrain),
      'Client brain must precede global image brain',
    );
    assert.ok(!capturedSystems[0].includes(customGlobalTextBrain), 'Image posts must not receive global text brain');
    assert.ok(!capturedSystems[1].includes(customGlobalBrain), 'Text posts must not receive global image brain');
    assert.ok(capturedSystems[1].includes('CLIENT_RULE_FIRST'));
    assert.ok(capturedSystems[1].includes(customGlobalTextBrain));
    assert.ok(
      capturedSystems[1].indexOf('CLIENT_RULE_FIRST') <
        capturedSystems[1].indexOf(customGlobalTextBrain),
      'Client brain must precede global text brain',
    );

    // 6. ZeoTool Studio TTS, Voices Catalog, and JSON WAV Voice Cloning
    process.env.ZEOTOOL_API_KEY = 'zt_live_test_key_123';
    delete process.env.ZEOTOOL_BASE_URL;
    const {
      cloneVoiceFromAudioBuffer,
      synthesizeSpeech,
    } = await import('../modules/content/tts.service.js');

    const capturedZeo: {
      clonePayload: Record<string, unknown> | null;
      ttsPayload: Record<string, unknown> | null;
    } = { clonePayload: null, ttsPayload: null };
    let authHeaderSeen = '';

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(baseUrl)) {
        return prevFetch(input, init);
      }
      const headersObj = (init?.headers || {}) as Record<string, string>;
      if (headersObj.Authorization) {
        authHeaderSeen = headersObj.Authorization;
      }

      if (url.startsWith('https://zeotool.com/api/public/v1/voices')) {
        return new Response(
          JSON.stringify({
            success: true,
            request_id: 'zt_req_voices',
            data: {
              total: 2,
              count: 2,
              voices: [
                {
                  voice_id: '21m00Tcm4TlvDq8ikWAM',
                  name: 'Rachel',
                  gender: 'female',
                  age: 'adult',
                  accent: 'American',
                  languages: ['en', 'bn'],
                },
                {
                  voice_id: 'bn_tanmoy_01',
                  name: 'Tanmoy',
                  gender: 'male',
                  age: 'young',
                  accent: 'Bengali',
                  languages: ['bn'],
                },
              ],
            },
          }),
          { status: 200 },
        );
      }

      if (url === 'https://zeotool.com/api/public/v1/voice-clones') {
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'GET') {
          return new Response(
            JSON.stringify({
              success: true,
              request_id: 'zt_req_list_clones',
              data: {
                voices: [
                  {
                    id: '5cc1fc47-6d87-4143-95a8-698538740f44',
                    voice_id: 'clone_2761976',
                    voice_name: 'Jahidul Alam',
                    description: 'Bangla finance presenter',
                    language: 'Bangla',
                    restricted: false,
                    created_at: '2026-12-08T09:04:02.243824+00:00',
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        const reqBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        capturedZeo.clonePayload = reqBody;
        return new Response(
          JSON.stringify({
            success: true,
            request_id: 'zt_req_clone',
            data: {
              id: 'uuid-clone-1',
              voice_id: 'clone_bangla_brand_01',
              voice_name: String(reqBody.voice_name || 'Brand Voice'),
            },
            usage: { credits_used: 0 },
          }),
          { status: 200 },
        );
      }

      if (url === 'https://zeotool.com/api/public/v1/text-to-speech') {
        const reqBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        capturedZeo.ttsPayload = reqBody;
        return new Response(
          JSON.stringify({
            success: true,
            request_id: 'zt_req_tts',
            data: {
              audio_url: 'https://cdn.zeotool.mock/tts/output.mp3',
              voice_id: String(reqBody.voice_id || ''),
              model: String(reqBody.model || 'eleven_v4'),
              generation_id: 'gen_1',
              format: 'mp3',
            },
            usage: { credits_used: 42, credit_type: 'voice_characters' },
          }),
          { status: 200 },
        );
      }

      if (url === 'https://cdn.zeotool.mock/tts/output.mp3') {
        return new Response(Buffer.from('MOCK_ZEOTOOL_MP3_BYTES'), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }

      return prevFetch(input, init);
    }) as typeof fetch;

    const voicesRes = await apiRequest<{
      ok: boolean;
      data: {
        total: number;
        voices: Array<{ voice_id: string; name: string }>;
        clones: Array<{ voice_id: string; voice_name: string }>;
      };
    }>('/api/v1/admin/tts/zeotool/voices?language=bn', { cookie: saCookie });
    assert.equal(voicesRes.status, 200, voicesRes.rawText);
    assert.equal(voicesRes.json.data.voices.length, 2);
    assert.equal(voicesRes.json.data.clones.length, 1);
    assert.equal(voicesRes.json.data.clones[0].voice_id, 'clone_2761976');
    assert.equal(voicesRes.json.data.clones[0].voice_name, 'Jahidul Alam');
    assert.equal(authHeaderSeen, 'Bearer zt_live_test_key_123');

    // Construct a minimal valid PCM WAV header (44 bytes) + 1600 zero samples
    const wavHeader = Buffer.alloc(44 + 3200);
    wavHeader.write('RIFF', 0);
    wavHeader.writeUInt32LE(36 + 3200, 4);
    wavHeader.write('WAVE', 8);
    wavHeader.write('fmt ', 12);
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20);
    wavHeader.writeUInt16LE(1, 22);
    wavHeader.writeUInt32LE(24000, 24);
    wavHeader.writeUInt32LE(48000, 28);
    wavHeader.writeUInt16LE(2, 32);
    wavHeader.writeUInt16LE(16, 34);
    wavHeader.write('data', 36);
    wavHeader.writeUInt32LE(3200, 40);

    const clonedZeo = await cloneVoiceFromAudioBuffer({
      title: 'The Wealth Blueprint Host',
      audioBuffer: wavHeader,
      fileName: 'host.wav',
      mimeType: 'audio/wav',
      targetProvider: 'zeotool',
    });
    assert.equal(clonedZeo.provider, 'zeotool');
    assert.equal(clonedZeo.voiceId, 'clone_bangla_brand_01');
    assert.ok(capturedZeo.clonePayload);
    assert.equal(capturedZeo.clonePayload.voice_name, 'The Wealth Blueprint Host');
    assert.equal(capturedZeo.clonePayload.language, 'bn');
    assert.equal(capturedZeo.clonePayload.remove_noise, true);
    assert.ok(
      typeof capturedZeo.clonePayload.audio_base64 === 'string' &&
        !String(capturedZeo.clonePayload.audio_base64).startsWith('data:'),
      'audio_base64 must omit data: prefix',
    );

    const osMod = await import('node:os');
    const pathMod = await import('node:path');
    const fsMod = await import('node:fs/promises');
    const tmpMp3 = pathMod.default.join(osMod.default.tmpdir(), `zt-tts-${Date.now()}.mp3`);
    try {
      const ttsOut = await synthesizeSpeech(
        'বাংলাদেশি তরুণদের জন্য আজকের বিনিয়োগ টিপস।',
        tmpMp3,
        {
          ttsProvider: 'zeotool',
          ttsZeoToolVoiceId: clonedZeo.voiceId,
          ttsZeoToolModelId: 'eleven_v4',
        },
      );
      assert.equal(ttsOut.provider, 'zeotool');
      assert.equal(ttsOut.voice, 'clone_bangla_brand_01');
      assert.equal(ttsOut.usedFallback, false);
      assert.ok(capturedZeo.ttsPayload);
      assert.equal(capturedZeo.ttsPayload.voice_id, 'clone_bangla_brand_01');
      assert.equal(capturedZeo.ttsPayload.model, 'eleven_v4');
      assert.equal(capturedZeo.ttsPayload.language_code, 'bn');
      const writtenMp3 = await fsMod.default.readFile(tmpMp3, 'utf8');
      assert.equal(writtenMp3, 'MOCK_ZEOTOOL_MP3_BYTES');
    } finally {
      await fsMod.default.rm(tmpMp3, { force: true }).catch(() => undefined);
    }

    // 7. Verify stale 'Processing' recovery claims crashed jobs cleanly after workerLockUntil expires
    const { PostLog } = await import('../modules/posts/posts.model.js');
    const { claimNextDuePostJob } = await import('../modules/posts/posts.service.js');
    const stuckJob = await PostLog.create({
      tenantId: 'stale-proc-tenant',
      userId: 'stale-proc-user',
      workspaceId: 'stale-proc-ws',
      postId: `stuck-${Date.now()}`,
      sheetRowIndex: 0,
      postType: 'Reel',
      topic: 'Interrupted Reel recovery check',
      scheduledTime: new Date(Date.now() - 120_000),
      status: 'Processing',
      workerLockOwner: 'dead-worker-1',
      workerLockUntil: new Date(Date.now() - 10_000),
      attemptCount: 1,
    });
    try {
      const recovered = await claimNextDuePostJob(
        'recovery-worker-2',
        new Date(),
        { tenantId: 'stale-proc-tenant' },
      );
      assert.ok(recovered, 'Expired Processing job must be claimed automatically');
      assert.equal(recovered._id.toString(), stuckJob._id.toString());
      assert.equal(recovered.attemptCount, 2);
      assert.equal(recovered.workerLockOwner, 'recovery-worker-2');
    } finally {
      await PostLog.deleteOne({ _id: stuckJob._id });
    }
  } finally {
    globalThis.fetch = prevFetch;
    if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
    if (prevAiProvider === undefined) delete process.env.AI_TEXT_PROVIDER;
    else process.env.AI_TEXT_PROVIDER = prevAiProvider;
    if (prevZeoToolKey === undefined) delete process.env.ZEOTOOL_API_KEY;
    else process.env.ZEOTOOL_API_KEY = prevZeoToolKey;
    if (prevZeoToolBaseUrl === undefined) delete process.env.ZEOTOOL_BASE_URL;
    else process.env.ZEOTOOL_BASE_URL = prevZeoToolBaseUrl;

    if (prevSettingsDoc) {
      const { _id: _omit, ...rest } = prevSettingsDoc;
      void _omit;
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
