import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { ObjectId } from 'mongodb';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { AuditLog } from '../modules/admin/auditLog.model.js';
import { InteractionLog } from '../modules/interactions/interactions.model.js';
import { PostLog } from '../modules/posts/posts.model.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { backfillLegacyTenantRecords } from '../modules/tenants/tenants.service.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

interface TestSessionUser {
  id: string;
  email: string;
  name: string;
  cookie: string;
}

const runTag = `slice2-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];
const createdWorkspaceIds: string[] = [];
const createdPostLogIds: string[] = [];
const createdInteractionLogIds: string[] = [];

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

  const res = await fetch(`${baseUrl}${path}`, {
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

  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] })
    .getSetCookie;
  const setCookies = typeof getSetCookie === 'function' ? getSetCookie.call(res.headers) : [];
  return { status: res.status, json, rawText, setCookies };
}

async function signUpTestUser(label: string): Promise<TestSessionUser> {
  const email = `${runTag}-${label}@example.test`;
  const name = `Test ${label}`;
  const password = 'TestPassword!12345';

  const res = await apiRequest<{
    user?: { id: string; email: string; name: string };
  }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: { email, name, password },
  });

  assert.equal(res.status, 200, `Signup failed for ${label}: ${res.rawText}`);
  assert.ok(res.json.user?.id, 'Signup must return user.id');

  const cookie = res.setCookies
    .map((c) => c.split(';')[0])
    .filter(Boolean)
    .join('; ');
  assert.ok(cookie, 'Signup must set session cookie');

  createdUserIds.push(res.json.user.id);
  return {
    id: res.json.user.id,
    email: res.json.user.email,
    name: res.json.user.name,
    cookie,
  };
}

async function setPlatformRoleInDb(
  userId: string,
  role: 'USER' | 'PLATFORM_OPERATOR' | 'SUPER_ADMIN',
): Promise<void> {
  const users = getDb().collection('user');
  const orConditions: Array<Record<string, unknown>> = [{ id: userId }];
  if (ObjectId.isValid(userId)) {
    orConditions.push({ _id: new ObjectId(userId) });
  }
  await users.updateOne({ $or: orConditions }, { $set: { platformRole: role } });
}

before(async () => {
  await connectToMongoDB();
  const app = createApp();
  server = app.listen(0);
  await new Promise<void>((resolve) => {
    server.once('listening', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object', 'Server must bind to ephemeral port');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  if (createdPostLogIds.length > 0) {
    await PostLog.deleteMany({ _id: { $in: createdPostLogIds } });
  }
  if (createdInteractionLogIds.length > 0) {
    await InteractionLog.deleteMany({ _id: { $in: createdInteractionLogIds } });
  }
  if (createdWorkspaceIds.length > 0) {
    await WorkspaceConfig.deleteMany({ _id: { $in: createdWorkspaceIds } });
  }
  if (createdTenantIds.length > 0) {
    await WorkspaceConfig.deleteMany({ tenantId: { $in: createdTenantIds } });
    await PostLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await InteractionLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await TenantMember.deleteMany({ tenantId: { $in: createdTenantIds } });
    await AuditLog.deleteMany({
      $or: [
        { tenantId: { $in: createdTenantIds } },
        { actorUserId: { $in: createdUserIds } },
      ],
    });
    await Tenant.deleteMany({ _id: { $in: createdTenantIds } });
  }
  if (createdUserIds.length > 0) {
    const db = getDb();
    const userObjectIds = createdUserIds
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    await db.collection('session').deleteMany({ userId: { $in: createdUserIds } });
    await db.collection('account').deleteMany({ userId: { $in: createdUserIds } });
    await db
      .collection('user')
      .deleteMany({
        $or: [{ id: { $in: createdUserIds } }, { _id: { $in: userObjectIds } }],
      });
  }

  await closeMongoDB();
});

test('Slice 2: Cross-tenant isolation, 5-role RBAC boundaries, and legacy migration', async () => {
  // 1. Provision 5 distinct users covering all roles
  const userA = await signUpTestUser('tenantA-admin');
  const userB = await signUpTestUser('tenantB-admin');
  const userC = await signUpTestUser('tenantA-member');
  const operatorUser = await signUpTestUser('platform-operator');
  const superAdminUser = await signUpTestUser('super-admin');

  // Verify `/api/v1/me` auto-provisions personal tenants with TENANT_ADMIN
  const meA = await apiRequest<{
    ok: boolean;
    data: {
      user: { platformRole: string };
      tenants: Array<{ id: string; role: string }>;
    };
  }>('/api/v1/me', { cookie: userA.cookie });
  assert.equal(meA.status, 200);
  assert.equal(meA.json.ok, true);
  assert.equal(meA.json.data.user.platformRole, 'USER');
  assert.equal(meA.json.data.tenants.length, 1);
  const tenantAId = meA.json.data.tenants[0].id;
  createdTenantIds.push(tenantAId);

  const meB = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: userB.cookie });
  const tenantBId = meB.json.data.tenants[0].id;
  createdTenantIds.push(tenantBId);

  const meC = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: userC.cookie });
  createdTenantIds.push(meC.json.data.tenants[0].id);

  const meOp = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: operatorUser.cookie });
  createdTenantIds.push(meOp.json.data.tenants[0].id);

  const meSuper = await apiRequest<{
    ok: boolean;
    data: { tenants: Array<{ id: string }> };
  }>('/api/v1/me', { cookie: superAdminUser.cookie });
  createdTenantIds.push(meSuper.json.data.tenants[0].id);

  // 2. Tenant A creates a workspace with a secret FB token
  const rawSecretToken = `EAAG_SECRET_TOKEN_${runTag}`;
  const createWsRes = await apiRequest<{
    ok: boolean;
    data: { workspace: { id: string; fbPageAccessTokenPreview: string } };
  }>('/api/v1/workspaces', {
    method: 'POST',
    cookie: userA.cookie,
    tenantId: tenantAId,
    body: {
      name: 'Tenant A Flagship Page',
      fbPageId: `10001_${runTag}`,
      fbPageAccessToken: rawSecretToken,
    },
  });
  assert.equal(createWsRes.status, 201);
  const wsAId = createWsRes.json.data.workspace.id;
  createdWorkspaceIds.push(wsAId);
  assert.ok(
    !createWsRes.rawText.includes(rawSecretToken),
    'Workspace creation response must mask access token',
  );

  // 3. Cross-tenant isolation: Tenant B cannot access Tenant A via header or workspace ID
  const crossHeaderRead = await apiRequest('/api/v1/workspaces', {
    cookie: userB.cookie,
    tenantId: tenantAId,
  });
  assert.equal(crossHeaderRead.status, 403);

  const crossUpdate = await apiRequest(`/api/v1/workspaces/${wsAId}`, {
    method: 'PUT',
    cookie: userB.cookie,
    tenantId: tenantBId,
    body: { name: 'Hijacked Name' },
  });
  assert.equal(crossUpdate.status, 404);

  const crossDelete = await apiRequest(`/api/v1/workspaces/${wsAId}`, {
    method: 'DELETE',
    cookie: userB.cookie,
    tenantId: tenantBId,
  });
  assert.equal(crossDelete.status, 404);

  // 4. TENANT_MEMBER vs TENANT_ADMIN boundary
  const inviteRes = await apiRequest<{
    ok: boolean;
    data: { member: { id: string; role: string; status: string } };
  }>(`/api/v1/tenants/${tenantAId}/members`, {
    method: 'POST',
    cookie: userA.cookie,
    tenantId: tenantAId,
    body: { email: userC.email, role: 'TENANT_MEMBER' },
  });
  assert.equal(inviteRes.status, 201);
  assert.equal(inviteRes.json.data.member.role, 'TENANT_MEMBER');
  assert.equal(inviteRes.json.data.member.status, 'active');

  // Member C CAN read Tenant A's workspaces & logs
  const memberReadWs = await apiRequest<{
    ok: boolean;
    data: { workspaces: Array<{ id: string }> };
  }>('/api/v1/workspaces', {
    cookie: userC.cookie,
    tenantId: tenantAId,
  });
  assert.equal(memberReadWs.status, 200);
  assert.equal(memberReadWs.json.data.workspaces[0].id, wsAId);

  // Member C CANNOT create/edit/delete workspaces or invite members
  const memberCreateWs = await apiRequest('/api/v1/workspaces', {
    method: 'POST',
    cookie: userC.cookie,
    tenantId: tenantAId,
    body: { name: 'Unauthorized Page' },
  });
  assert.equal(memberCreateWs.status, 403);

  const memberInvite = await apiRequest(`/api/v1/tenants/${tenantAId}/members`, {
    method: 'POST',
    cookie: userC.cookie,
    tenantId: tenantAId,
    body: { email: userB.email, role: 'TENANT_MEMBER' },
  });
  assert.equal(memberInvite.status, 403);

  // 5. Regular USER cannot access /api/v1/admin/*
  const userAdminDeny = await apiRequest('/api/v1/admin/tenants', {
    cookie: userA.cookie,
  });
  assert.equal(userAdminDeny.status, 403);

  // 6. PLATFORM_OPERATOR can inspect sanitized diagnostics & retry failed jobs, but NOT suspend/change roles
  await setPlatformRoleInDb(operatorUser.id, 'PLATFORM_OPERATOR');

  const failedJob = await PostLog.create({
    tenantId: tenantAId,
    userId: userA.id,
    workspaceId: wsAId,
    fbPageId: `10001_${runTag}`,
    postId: `FAIL-${runTag}`,
    sheetRowIndex: 2,
    postType: 'Text',
    topic: 'Test Failed Job',
    scheduledTime: new Date(),
    status: 'Failed',
    errorLogs: '401 Token Expired',
  });
  createdPostLogIds.push(failedJob._id.toString());

  const opDiagRes = await apiRequest<{
    ok: boolean;
    data: {
      workspaces: Array<{ hasFbPageAccessToken: boolean; fbPageAccessTokenPreview: string }>;
      failedJobs: Array<{ id: string; status: string }>;
    };
  }>(`/api/v1/admin/tenants/${tenantAId}/diagnostics`, {
    cookie: operatorUser.cookie,
  });
  assert.equal(opDiagRes.status, 200);
  assert.equal(opDiagRes.json.data.workspaces[0].hasFbPageAccessToken, true);
  assert.ok(
    !opDiagRes.rawText.includes(rawSecretToken),
    'PLATFORM_OPERATOR diagnostics must NEVER leak raw tokens',
  );

  const opRetryRes = await apiRequest<{
    ok: boolean;
    data: { job: { status: string } };
  }>(`/api/v1/admin/posts/${failedJob._id.toString()}/retry`, {
    method: 'POST',
    cookie: operatorUser.cookie,
  });
  assert.equal(opRetryRes.status, 200);
  assert.equal(opRetryRes.json.data.job.status, 'Pending');

  const opSuspendDeny = await apiRequest(`/api/v1/admin/tenants/${tenantAId}/status`, {
    method: 'PATCH',
    cookie: operatorUser.cookie,
    body: { status: 'suspended' },
  });
  assert.equal(opSuspendDeny.status, 403);

  const opRoleDeny = await apiRequest(`/api/v1/admin/users/${userA.id}/role`, {
    method: 'PATCH',
    cookie: operatorUser.cookie,
    body: { platformRole: 'SUPER_ADMIN' },
  });
  assert.equal(opRoleDeny.status, 403);

  // 7. SUPER_ADMIN can suspend/activate tenants, view audit logs, and manage platform roles
  await setPlatformRoleInDb(superAdminUser.id, 'SUPER_ADMIN');

  const suspendRes = await apiRequest(`/api/v1/admin/tenants/${tenantAId}/status`, {
    method: 'PATCH',
    cookie: superAdminUser.cookie,
    body: { status: 'suspended', reason: 'Slice 2 test suspension' },
  });
  assert.equal(suspendRes.status, 200);

  // Suspended tenant user is immediately blocked from tenant routes
  const suspendedAccess = await apiRequest('/api/v1/workspaces', {
    cookie: userA.cookie,
    tenantId: tenantAId,
  });
  assert.equal(suspendedAccess.status, 403);

  // Re-activate tenant
  const activateRes = await apiRequest(`/api/v1/admin/tenants/${tenantAId}/status`, {
    method: 'PATCH',
    cookie: superAdminUser.cookie,
    body: { status: 'active' },
  });
  assert.equal(activateRes.status, 200);

  const restoredAccess = await apiRequest('/api/v1/workspaces', {
    cookie: userA.cookie,
    tenantId: tenantAId,
  });
  assert.equal(restoredAccess.status, 200);

  const auditRes = await apiRequest<{
    ok: boolean;
    data: { logs: Array<{ action: string }> };
  }>('/api/v1/admin/audit-logs?limit=10', {
    cookie: superAdminUser.cookie,
  });
  assert.equal(auditRes.status, 200);
  assert.ok(
    auditRes.json.data.logs.some((l) => l.action === 'TENANT_SUSPENDED'),
    'Audit log must record TENANT_SUSPENDED',
  );

  // 8. Backward-compatible migration: legacy records with empty tenantId migrate intact
  const legacyUserId = `legacy-${runTag}`;
  const legacyWs = await WorkspaceConfig.create({
    tenantId: '',
    userId: legacyUserId,
    name: 'Legacy Pre-Tenant Page',
    fbPageId: `legacy-fb-${runTag}`,
  });
  createdWorkspaceIds.push(legacyWs._id.toString());

  const legacyPost = await PostLog.create({
    tenantId: '',
    userId: legacyUserId,
    workspaceId: legacyWs._id.toString(),
    fbPageId: `legacy-fb-${runTag}`,
    postId: `LEG-${runTag}`,
    sheetRowIndex: 2,
    postType: 'Text',
    topic: 'Legacy Topic',
    scheduledTime: new Date(),
    status: 'Published',
  });
  createdPostLogIds.push(legacyPost._id.toString());

  const legacyInteraction = await InteractionLog.create({
    tenantId: '',
    userId: legacyUserId,
    workspaceId: legacyWs._id.toString(),
    fbPageId: `legacy-fb-${runTag}`,
    type: 'comment',
    senderId: 'sender-1',
    userText: 'Hi',
    aiReplyText: 'Hello!',
  });
  createdInteractionLogIds.push(legacyInteraction._id.toString());

  await backfillLegacyTenantRecords();

  const migratedWs = await WorkspaceConfig.findById(legacyWs._id);
  const migratedPost = await PostLog.findById(legacyPost._id);
  const migratedInteraction = await InteractionLog.findById(legacyInteraction._id);

  assert.ok(migratedWs?.tenantId, 'Legacy workspace must receive backfilled tenantId');
  createdTenantIds.push(migratedWs.tenantId);
  assert.equal(migratedPost?.tenantId, migratedWs.tenantId);
  assert.equal(migratedInteraction?.tenantId, migratedWs.tenantId);

  const legacyMembership = await TenantMember.findOne({
    tenantId: migratedWs.tenantId,
    userId: legacyUserId,
  });
  assert.equal(legacyMembership?.role, 'TENANT_ADMIN');
});
