import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ObjectId } from 'mongodb';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
import { MailPayload, setTestMailerHandler } from '../core/mailer.js';
import {
  assertSafeLocalMediaPath,
  isPublicHttpUrlSyntax,
  sanitizeRequestOriginHint,
} from '../core/urlSecurity.js';
import { readMobileOauthPollSession } from '../modules/auth/mobileOauth.service.js';
import { SocialChannel } from '../modules/channels/channels.model.js';
import { PostLog } from '../modules/posts/posts.model.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const runTag = `sec1-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

let server: http.Server;
let baseUrl = '';

async function apiReq<T = Record<string, unknown>>(
  reqPath: string,
  options: {
    method?: string;
    cookie?: string;
    bearer?: string;
    tenantId?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<{
  status: number;
  json: T;
  rawText: string;
  headers: Headers;
  setCookies: string[];
}> {
  const headers: Record<string, string> = {
    Origin: getAllowedOrigins()[0] || 'http://localhost:3000',
    ...(options.headers || {}),
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.bearer) headers.Authorization = `Bearer ${options.bearer}`;
  if (options.tenantId) headers['X-Tenant-Id'] = options.tenantId;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${reqPath}`, {
    method: options.method || 'GET',
    headers,
    redirect: 'manual',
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
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];

  return { status: res.status, json, rawText, headers: res.headers, setCookies };
}

function cookieFromSetCookies(setCookies: string[]): string {
  return setCookies
    .map((line) => line.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ');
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
  setTestMailerHandler(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));

  const uniqueTenants = Array.from(new Set(createdTenantIds.filter(Boolean)));
  if (uniqueTenants.length > 0) {
    await Promise.all([
      PostLog.deleteMany({ tenantId: { $in: uniqueTenants } }),
      SocialChannel.deleteMany({ tenantId: { $in: uniqueTenants } }),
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

test('Phase 1 Security: SSRF, path traversal, Host header, deleted JWT, OAuth CSRF, unverified invite hijack, cross-tenant channel, and webhook XSS', async () => {
  // 1. SSRF & local file path security helpers
  assert.equal(isPublicHttpUrlSyntax('http://127.0.0.1:5000/secret'), false);
  assert.equal(isPublicHttpUrlSyntax('http://localhost/admin'), false);
  assert.equal(isPublicHttpUrlSyntax('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isPublicHttpUrlSyntax('http://10.0.0.5/internal'), false);
  assert.equal(isPublicHttpUrlSyntax('http://192.168.1.1/'), false);
  assert.equal(isPublicHttpUrlSyntax('http://[::1]:3000/'), false);
  assert.equal(isPublicHttpUrlSyntax('http://[::ffff:127.0.0.1]/'), false);
  assert.equal(isPublicHttpUrlSyntax('https://cdn.example.com/photo.png'), true);

  await assert.rejects(() => assertSafeLocalMediaPath('.env'), /outside authorized uploads/);
  await assert.rejects(() => assertSafeLocalMediaPath('../../etc/passwd'), /outside authorized uploads/);
  const okUpload = await assertSafeLocalMediaPath(path.resolve(process.cwd(), 'uploads/images/sample.png'));
  assert.ok(okUpload.includes('uploads'));

  assert.equal(sanitizeRequestOriginHint('evil.attacker.com', 'https'), undefined);
  assert.equal(sanitizeRequestOriginHint('localhost:3000', 'http'), 'http://localhost:3000');

  // 2. Provision victim + attacker users and test unverified invite protection
  const sentMails: MailPayload[] = [];
  setTestMailerHandler(async (mail) => {
    sentMails.push(mail);
  });

  const victimSignUp = await apiReq<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: {
      name: 'Victim Owner',
      email: `${runTag}-victim@example.com`,
      password: 'Password#1234',
    },
  });
  assert.equal(victimSignUp.status, 200);
  const victimId = victimSignUp.json.user!.id;
  createdUserIds.push(victimId);
  const victimCookie = cookieFromSetCookies(victimSignUp.setCookies);

  const victimMe = await apiReq<{ data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
    cookie: victimCookie,
  });
  const victimTenantId = victimMe.json.data.tenants[0].id;
  createdTenantIds.push(victimTenantId);

  // Victim invites an unverified target email as TENANT_ADMIN
  const invitedEmail = `${runTag}-invited-admin@example.com`;
  const inviteRes = await apiReq(`/api/v1/tenants/${victimTenantId}/members`, {
    method: 'POST',
    cookie: victimCookie,
    tenantId: victimTenantId,
    body: { email: invitedEmail, role: 'TENANT_ADMIN' },
  });
  assert.equal(inviteRes.status, 201);

  // Attacker registers that email WITHOUT verifying OTP
  const hijackSignUp = await apiReq<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: {
      name: 'Unverified Attacker',
      email: invitedEmail,
      password: 'Password#1234',
    },
  });
  assert.equal(hijackSignUp.status, 200);
  const hijackUserId = hijackSignUp.json.user!.id;
  createdUserIds.push(hijackUserId);
  const hijackCookie = cookieFromSetCookies(hijackSignUp.setCookies);

  const hijackMeBefore = await apiReq<{ data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
    cookie: hijackCookie,
  });
  createdTenantIds.push(...hijackMeBefore.json.data.tenants.map((t) => t.id));
  assert.equal(
    hijackMeBefore.json.data.tenants.some((t) => t.id === victimTenantId),
    false,
    'Unverified signup must NOT auto-claim pending organization invitations',
  );

  // Once email IS verified via OTP, pending invite activates legitimately
  const otpMail = sentMails.find((m) => m.to === invitedEmail);
  assert.ok(otpMail);
  const otp = (otpMail.subject.match(/\b(\d{6})\b/) || otpMail.text.match(/\b(\d{6})\b/))?.[1] || '';
  assert.match(otp, /^\d{6}$/);
  const verifyOtpRes = await apiReq('/api/auth/email-otp/verify-email', {
    method: 'POST',
    body: { email: invitedEmail, otp },
  });
  assert.equal(verifyOtpRes.status, 200);

  const legitMeAfter = await apiReq<{ data: { tenants: Array<{ id: string; role: string }> } }>(
    '/api/v1/me',
    { cookie: hijackCookie },
  );
  assert.equal(
    legitMeAfter.json.data.tenants.some((t) => t.id === victimTenantId && t.role === 'TENANT_ADMIN'),
    true,
    'Verified user must activate pending invite cleanly',
  );

  // 3. Mobile OAuth CSRF attack via attacker pollId without flow cookie is blocked
  const initRes = await apiReq<{ data: { pollId: string } }>('/api/v1/auth/google/mobile-init', {
    method: 'POST',
  });
  assert.equal(initRes.status, 200);
  const attackerPollId = initRes.json.data.pollId;

  const forgedCb = await apiReq(
    `/api/v1/auth/google/mobile-callback?pollId=${encodeURIComponent(attackerPollId)}`,
    { cookie: victimCookie },
  );
  assert.equal(forgedCb.status, 302);
  assert.ok(
    forgedCb.headers.get('location')?.includes('invalid_oauth_state'),
    'Forged mobile callback without HttpOnly flowNonce cookie must fail with invalid_oauth_state',
  );
  const pollState = await readMobileOauthPollSession(attackerPollId);
  assert.equal(pollState.status, 'pending', 'Poll session must never become ready on CSRF callback');

  // 4. Cross-tenant channel hijack + path/SSRF rejection in post scheduling & studio
  const wsRes = await apiReq<{ data: { workspace: { id: string } } }>('/api/v1/workspaces', {
    method: 'POST',
    cookie: victimCookie,
    tenantId: victimTenantId,
    body: { name: 'Victim WS', aiBrainText: 'Helpful brain' },
  });
  assert.equal(wsRes.status, 201);
  const victimWsId = wsRes.json.data.workspace.id;

  const sharedPageId = `fb-page-${runTag}`;
  const connectVictim = await apiReq<{ data: { channel: { id: string } } }>(
    '/api/v1/channels/connect/facebook',
    {
      method: 'POST',
      cookie: victimCookie,
      tenantId: victimTenantId,
      body: {
        workspaceId: victimWsId,
        externalAccountId: sharedPageId,
        displayName: 'Victim Page',
        accessToken: 'test-token-victim',
        webhookVerifyToken: `<script>alert(1)</script>-${runTag}`,
      },
    },
  );
  assert.equal(connectVictim.status, 201);
  const victimChannelId = connectVictim.json.data.channel.id;

  // XSS check on Meta verify challenge
  const xssRes = await apiReq(
    `/api/v1/webhooks/social/facebook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(
      `<script>alert(1)</script>-${runTag}`,
    )}&hub.challenge=${encodeURIComponent('<script>alert(1)</script>')}`,
  );
  assert.equal(xssRes.status, 200);
  assert.ok(xssRes.headers.get('content-type')?.startsWith('text/plain'));

  // Attacker tenant attempts to hijack same externalAccountId
  const attackerSignUp = await apiReq<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: {
      name: 'Channel Attacker',
      email: `${runTag}-ch-attacker@example.com`,
      password: 'Password#1234',
    },
  });
  const attackerId = attackerSignUp.json.user!.id;
  createdUserIds.push(attackerId);
  const attackerCookie = cookieFromSetCookies(attackerSignUp.setCookies);
  const attackerMe = await apiReq<{ data: { tenants: Array<{ id: string }> } }>('/api/v1/me', {
    cookie: attackerCookie,
  });
  const attackerTenantId = attackerMe.json.data.tenants[0].id;
  createdTenantIds.push(attackerTenantId);

  const attackerWsRes = await apiReq<{ data: { workspace: { id: string } } }>('/api/v1/workspaces', {
    method: 'POST',
    cookie: attackerCookie,
    tenantId: attackerTenantId,
    body: { name: 'Attacker WS' },
  });
  assert.equal(attackerWsRes.status, 201);

  const hijackChannelRes = await apiReq('/api/v1/channels/connect/facebook', {
    method: 'POST',
    cookie: attackerCookie,
    tenantId: attackerTenantId,
    body: {
      workspaceId: attackerWsRes.json.data.workspace.id,
      externalAccountId: sharedPageId,
      displayName: 'Spoofed Victim Page',
      accessToken: 'test-token-attacker',
    },
  });
  assert.equal(hijackChannelRes.status, 409, 'Cross-tenant duplicate channel ID must be blocked');

  // Local .env path & metadata SSRF URL rejected on post schedule
  const badPathSchedule = await apiReq('/api/v1/posts/schedule', {
    method: 'POST',
    cookie: victimCookie,
    tenantId: victimTenantId,
    body: {
      workspaceId: victimWsId,
      channelId: victimChannelId,
      postType: 'Image',
      topic: 'Secret Exfil',
      caption: 'Test',
      mediaPath: '.env',
    },
  });
  assert.equal(badPathSchedule.status, 400);

  const ssrfSchedule = await apiReq('/api/v1/posts/schedule', {
    method: 'POST',
    cookie: victimCookie,
    tenantId: victimTenantId,
    body: {
      workspaceId: victimWsId,
      channelId: victimChannelId,
      postType: 'Image',
      topic: 'SSRF Exfil',
      caption: 'Test',
      mediaUrl: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
    },
  });
  assert.equal(ssrfSchedule.status, 400);

  // 5. Deleted user must be rejected even with a valid JWT
  const jwtRes = await apiReq<{ token?: string }>('/api/auth/token', { cookie: attackerCookie });
  assert.equal(jwtRes.status, 200);
  const attackerJwt = jwtRes.json.token || '';
  assert.ok(attackerJwt);

  const db = getDb();
  const attackerObjIds = ObjectId.isValid(attackerId) ? [new ObjectId(attackerId)] : [];
  await db.collection('user').deleteMany({
    $or: [{ id: attackerId }, { _id: { $in: attackerObjIds } }],
  });

  const deletedUserReq = await apiReq('/api/v1/profile', { bearer: attackerJwt });
  assert.equal(deletedUserReq.status, 401, 'Deleted user JWT must be rejected with 401');
});
