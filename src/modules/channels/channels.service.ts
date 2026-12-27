import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { getSocialChannelAdapter } from '../../channels/registry.js';
import { SocialPlatform } from '../../channels/types.js';
import { getAllowedOrigins } from '../../config/env.js';
import { decryptSecret, encryptSecret } from '../../core/crypto.js';
import { AppError } from '../../core/errors.js';
import { assertChannelQuotaAvailable } from '../billing/quota.service.js';
import { IWorkspaceConfig, WorkspaceConfig } from '../workspaces/workspaces.model.js';
import { ISocialChannel, SocialChannel, SocialChannelStatus } from './channels.model.js';

export interface ConnectChannelInput {
  tenantId: string;
  workspaceId: string;
  platform: SocialPlatform;
  externalAccountId: string;
  displayName?: string;
  accessToken: string;
  refreshToken?: string;
  webhookVerifyToken?: string;
  scopes?: string[];
  autoPostEnabled?: boolean;
  autoCommentReplyEnabled?: boolean;
  autoInboxReplyEnabled?: boolean;
  verifyWithProvider?: boolean;
}

export interface UpdateChannelInput {
  workspaceId?: string;
  displayName?: string;
  accessToken?: string;
  refreshToken?: string;
  webhookVerifyToken?: string;
  autoPostEnabled?: boolean;
  autoCommentReplyEnabled?: boolean;
  autoInboxReplyEnabled?: boolean;
  status?: SocialChannelStatus;
}

function getOAuthStateSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET || process.env.ENCRYPTION_KEY;
  if (!secret) {
    throw new AppError('BETTER_AUTH_SECRET is required for OAuth state signing', 500, 'INTERNAL_ERROR');
  }
  return secret;
}

function signOAuthState(payload: Record<string, unknown>): string {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getOAuthStateSecret())
    .update(data)
    .digest('base64url');
  return `${data}.${sig}`;
}

function verifyOAuthState<T>(state: string): T {
  const [data, sig] = state.split('.');
  if (!data || !sig) {
    throw new AppError('Invalid OAuth state', 400, 'VALIDATION_ERROR');
  }
  const expectedSig = crypto
    .createHmac('sha256', getOAuthStateSecret())
    .update(data)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new AppError('Tampered OAuth state signature', 401, 'UNAUTHORIZED');
  }

  const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as T & {
    exp?: number;
  };
  if (parsed.exp && Date.now() > parsed.exp) {
    throw new AppError('OAuth state expired. Restart connection.', 400, 'VALIDATION_ERROR');
  }
  return parsed;
}

export async function listChannels(
  tenantId: string,
  workspaceId?: string,
): Promise<ISocialChannel[]> {
  const filter: Record<string, unknown> = { tenantId };
  if (workspaceId && workspaceId.trim()) {
    filter.workspaceId = workspaceId.trim();
  }
  return SocialChannel.find(filter).sort({ createdAt: 1 });
}

export async function connectChannel(
  input: ConnectChannelInput,
): Promise<ISocialChannel> {
  if (!mongoose.Types.ObjectId.isValid(input.workspaceId)) {
    throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
  }

  const workspace = await WorkspaceConfig.findOne({
    _id: input.workspaceId,
    tenantId: input.tenantId,
  });
  if (!workspace) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  const adapter = getSocialChannelAdapter(input.platform);
  const cleanExternalId = input.externalAccountId.trim();
  const cleanToken = input.accessToken.trim();
  if (!cleanExternalId || !cleanToken) {
    throw new AppError(
      'externalAccountId and accessToken are required',
      400,
      'VALIDATION_ERROR',
    );
  }

  const tokenInfo = await resolveMetaChannelTokenDetails(
    input.platform,
    cleanExternalId,
    cleanToken,
  );
  const effectiveToken = tokenInfo.accessToken;

  let resolvedExternalId = cleanExternalId;
  let resolvedDisplayName = input.displayName?.trim() || cleanExternalId;

  if (input.verifyWithProvider) {
    const check = await adapter.validateCredentials(cleanExternalId, effectiveToken);
    resolvedExternalId = check.externalAccountId;
    if (!input.displayName?.trim() && check.displayName) {
      resolvedDisplayName = check.displayName;
    }
  }

  const crossTenantExisting = await SocialChannel.findOne({
    tenantId: { $ne: input.tenantId },
    platform: input.platform,
    externalAccountId: resolvedExternalId,
    status: { $ne: 'disconnected' },
  });
  if (crossTenantExisting) {
    throw new AppError(
      `${input.platform} account ${resolvedExternalId} is already connected to another organization.`,
      409,
      'CONFLICT',
    );
  }

  const existing = await SocialChannel.findOne({
    tenantId: input.tenantId,
    platform: input.platform,
    externalAccountId: resolvedExternalId,
  });

  if (existing && existing.workspaceId !== input.workspaceId) {
    throw new AppError(
      `${input.platform} account ${resolvedExternalId} is already connected to another workspace in this organization.`,
      409,
      'CONFLICT',
    );
  }

  if (!existing) {
    await assertChannelQuotaAvailable(input.tenantId, input.platform);
  }

  const encryptedAccessToken = encryptSecret(effectiveToken);
  const encryptedRefreshToken = input.refreshToken?.trim()
    ? encryptSecret(input.refreshToken.trim())
    : existing?.encryptedRefreshToken || '';

  if (existing) {
    existing.displayName = resolvedDisplayName;
    existing.encryptedAccessToken = encryptedAccessToken;
    existing.encryptedRefreshToken = encryptedRefreshToken;
    existing.tokenExpiresAt = tokenInfo.tokenExpiresAt;
    if (typeof input.webhookVerifyToken === 'string') {
      existing.webhookVerifyToken = input.webhookVerifyToken.trim();
    }
    if (typeof input.autoPostEnabled === 'boolean') {
      existing.autoPostEnabled = input.autoPostEnabled;
    }
    if (typeof input.autoCommentReplyEnabled === 'boolean') {
      existing.autoCommentReplyEnabled = input.autoCommentReplyEnabled;
    }
    if (typeof input.autoInboxReplyEnabled === 'boolean') {
      existing.autoInboxReplyEnabled = input.autoInboxReplyEnabled;
    }
    if (Array.isArray(input.scopes)) {
      existing.scopes = input.scopes;
    }
    existing.status = 'connected';
    await existing.save();
    return existing;
  }

  return SocialChannel.create({
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
    platform: input.platform,
    externalAccountId: resolvedExternalId,
    displayName: resolvedDisplayName,
    encryptedAccessToken,
    encryptedRefreshToken,
    tokenExpiresAt: tokenInfo.tokenExpiresAt,
    scopes: input.scopes || [],
    webhookVerifyToken: input.webhookVerifyToken?.trim() || '',
    autoPostEnabled: input.autoPostEnabled ?? true,
    autoCommentReplyEnabled: input.autoCommentReplyEnabled ?? false,
    autoInboxReplyEnabled: input.autoInboxReplyEnabled ?? false,
    status: 'connected',
  });
}

/**
 * Best-effort upgrade of short-lived Meta User tokens to long-lived / non-expiring Page tokens
 * and inspection of `debug_token` `expires_at` when `META_APP_ID` + `META_APP_SECRET` are set.
 */
async function resolveMetaChannelTokenDetails(
  platform: SocialPlatform,
  externalAccountId: string,
  accessToken: string,
): Promise<{ accessToken: string; tokenExpiresAt: Date | null }> {
  if (
    (platform !== 'facebook' && platform !== 'instagram') ||
    process.env.NODE_ENV === 'test' ||
    accessToken.startsWith('test-')
  ) {
    return { accessToken, tokenExpiresAt: null };
  }

  const appId = process.env.META_APP_ID?.trim() || '';
  const appSecret = process.env.META_APP_SECRET?.trim() || '';
  const version = process.env.META_GRAPH_API_VERSION?.trim() || 'v21.0';
  let resolvedToken = accessToken;

  if (appId && appSecret) {
    try {
      const exchangeUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
      exchangeUrl.searchParams.set('grant_type', 'fb_exchange_token');
      exchangeUrl.searchParams.set('client_id', appId);
      exchangeUrl.searchParams.set('client_secret', appSecret);
      exchangeUrl.searchParams.set('fb_exchange_token', accessToken);

      const exchangeRes = await fetch(exchangeUrl.toString(), {
        signal: AbortSignal.timeout(4000),
      });
      if (exchangeRes.ok) {
        const exchangeJson = (await exchangeRes.json()) as { access_token?: string };
        if (exchangeJson.access_token) {
          resolvedToken = exchangeJson.access_token;
        }
      }
    } catch {
      // Keep original token if Meta exchange is unavailable or token is a System User token
    }
  }

  // Derive the dedicated Page Access Token for both User tokens and System User tokens.
  if (platform === 'facebook') {
    try {
      const pageRes = await fetch(
        `https://graph.facebook.com/${version}/${encodeURIComponent(
          externalAccountId,
        )}?fields=access_token&access_token=${encodeURIComponent(resolvedToken)}`,
        { signal: AbortSignal.timeout(4000) },
      );
      if (pageRes.ok) {
        const pageJson = (await pageRes.json()) as { access_token?: string };
        if (pageJson.access_token) {
          resolvedToken = pageJson.access_token;
        }
      }
    } catch {
      // Keep token as-is if already a Page token or network timeout
    }
  }

  let tokenExpiresAt: Date | null = null;
  if (appId && appSecret) {
    try {
      const debugUrl = new URL(`https://graph.facebook.com/${version}/debug_token`);
      debugUrl.searchParams.set('input_token', resolvedToken);
      debugUrl.searchParams.set('access_token', `${appId}|${appSecret}`);
      const debugRes = await fetch(debugUrl.toString(), {
        signal: AbortSignal.timeout(4000),
      });
      if (debugRes.ok) {
        const debugJson = (await debugRes.json()) as {
          data?: { expires_at?: number; is_valid?: boolean };
        };
        const expiresAt = debugJson.data?.expires_at;
        if (typeof expiresAt === 'number' && expiresAt > 0) {
          tokenExpiresAt = new Date(expiresAt * 1000);
        }
      }
    } catch {
      // Non-fatal metadata lookup
    }
  }

  return { accessToken: resolvedToken, tokenExpiresAt };
}

export async function updateChannel(params: {
  tenantId: string;
  channelId: string;
  patch: UpdateChannelInput;
}): Promise<ISocialChannel> {
  if (!mongoose.Types.ObjectId.isValid(params.channelId)) {
    throw new AppError('Invalid channel ID', 400, 'VALIDATION_ERROR');
  }

  const existing = await SocialChannel.findOne({
    _id: params.channelId,
    tenantId: params.tenantId,
  });
  if (!existing) {
    throw new AppError('SocialChannel not found', 404, 'NOT_FOUND');
  }

  const setFields: Record<string, unknown> = {};
  if (typeof params.patch.workspaceId === 'string' && params.patch.workspaceId.trim()) {
    const targetWsId = params.patch.workspaceId.trim();
    if (!mongoose.Types.ObjectId.isValid(targetWsId)) {
      throw new AppError('Invalid target workspaceId', 400, 'VALIDATION_ERROR');
    }
    const targetWs = await WorkspaceConfig.findOne({
      _id: targetWsId,
      tenantId: params.tenantId,
    });
    if (!targetWs) {
      throw new AppError('Target workspace not found', 404, 'NOT_FOUND');
    }
    setFields.workspaceId = targetWsId;
  }
  if (typeof params.patch.displayName === 'string' && params.patch.displayName.trim()) {
    setFields.displayName = params.patch.displayName.trim();
  }
  if (typeof params.patch.accessToken === 'string' && params.patch.accessToken.trim()) {
    const tokenInfo = await resolveMetaChannelTokenDetails(
      existing.platform,
      existing.externalAccountId,
      params.patch.accessToken.trim(),
    );
    setFields.encryptedAccessToken = encryptSecret(tokenInfo.accessToken);
    setFields.tokenExpiresAt = tokenInfo.tokenExpiresAt;
    setFields.status = 'connected';
  }
  if (typeof params.patch.refreshToken === 'string' && params.patch.refreshToken.trim()) {
    setFields.encryptedRefreshToken = encryptSecret(params.patch.refreshToken.trim());
  }
  if (typeof params.patch.webhookVerifyToken === 'string') {
    setFields.webhookVerifyToken = params.patch.webhookVerifyToken.trim();
  }
  if (typeof params.patch.autoPostEnabled === 'boolean') {
    setFields.autoPostEnabled = params.patch.autoPostEnabled;
  }
  if (typeof params.patch.autoCommentReplyEnabled === 'boolean') {
    setFields.autoCommentReplyEnabled = params.patch.autoCommentReplyEnabled;
  }
  if (typeof params.patch.autoInboxReplyEnabled === 'boolean') {
    setFields.autoInboxReplyEnabled = params.patch.autoInboxReplyEnabled;
  }
  if (
    params.patch.status === 'connected' ||
    params.patch.status === 'token_expired' ||
    params.patch.status === 'disconnected'
  ) {
    setFields.status = params.patch.status;
  }

  const updated = await SocialChannel.findOneAndUpdate(
    { _id: params.channelId, tenantId: params.tenantId },
    { $set: setFields },
    { returnDocument: 'after' },
  );

  if (!updated) {
    throw new AppError('SocialChannel not found', 404, 'NOT_FOUND');
  }
  return updated;
}

export async function disconnectChannel(
  tenantId: string,
  channelId: string,
): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(channelId)) {
    throw new AppError('Invalid channel ID', 400, 'VALIDATION_ERROR');
  }
  const deleted = await SocialChannel.findOneAndDelete({
    _id: channelId,
    tenantId,
  });
  if (!deleted) {
    throw new AppError('SocialChannel not found', 404, 'NOT_FOUND');
  }
}

/**
 * Generates Meta OAuth 2.0 authorization URL covering Facebook Pages + Instagram Business Accounts.
 */
export async function buildMetaOAuthAuthorizeUrl(params: {
  tenantId: string;
  workspaceId: string;
  platform: 'facebook' | 'instagram';
}): Promise<{ authorizeUrl: string }> {
  const appId = process.env.META_APP_ID?.trim() || '';
  if (!appId) {
    throw new AppError(
      'META_APP_ID is not configured in backend/.env. Use direct token connection or set META_APP_ID.',
      400,
      'VALIDATION_ERROR',
    );
  }

  if (!mongoose.Types.ObjectId.isValid(params.workspaceId)) {
    throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
  }
  const ws = await WorkspaceConfig.findOne({
    _id: params.workspaceId,
    tenantId: params.tenantId,
  });
  if (!ws) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  const existingForPlatform = await SocialChannel.countDocuments({
    tenantId: params.tenantId,
    platform: params.platform,
    status: { $ne: 'disconnected' },
  });
  if (existingForPlatform === 0) {
    await assertChannelQuotaAvailable(params.tenantId, params.platform);
  }

  const backendBase = (
    process.env.BACKEND_URL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim() ||
    `http://localhost:${Number(process.env.PORT) || 5000}`
  ).replace(/\/+$/, '');
  const redirectUri = `${backendBase}/api/v1/channels/callback/${params.platform}`;
  const version = process.env.META_GRAPH_API_VERSION?.trim() || 'v21.0';

  const scopes =
    params.platform === 'instagram'
      ? [
          'pages_show_list',
          'pages_read_engagement',
          'pages_manage_metadata',
          'instagram_basic',
          'instagram_content_publish',
          'instagram_manage_comments',
          'instagram_manage_messages',
        ]
      : [
          'pages_show_list',
          'pages_manage_posts',
          'pages_read_engagement',
          'pages_manage_metadata',
          'pages_manage_engagement',
          'pages_messaging',
        ];

  const state = signOAuthState({
    tenantId: params.tenantId,
    workspaceId: params.workspaceId,
    platform: params.platform,
    exp: Date.now() + 15 * 60 * 1000,
  });

  const configId =
    params.platform === 'instagram'
      ? process.env.META_INSTAGRAM_CONFIG_ID?.trim() || ''
      : process.env.META_FACEBOOK_CONFIG_ID?.trim() || '';

  const url = new URL(`https://www.facebook.com/${version}/dialog/oauth`);
  url.searchParams.set('client_id', appId);
  url.searchParams.set('redirect_uri', redirectUri);
  if (configId) {
    // Facebook Login for Business uses config_id instead of explicit scope=
    url.searchParams.set('config_id', configId);
    url.searchParams.set('override_default_response_type', 'true');
  } else {
    url.searchParams.set('scope', scopes.join(','));
  }
  url.searchParams.set('state', state);
  url.searchParams.set('response_type', 'code');

  return { authorizeUrl: url.toString() };
}

/**
 * Exchanges Meta OAuth `code` for Page/Instagram tokens and saves encrypted `SocialChannel` rows.
 */
export async function handleMetaOAuthCallback(params: {
  platform: 'facebook' | 'instagram';
  code: string;
  state: string;
}): Promise<{ redirectUrl: string; connectedCount: number }> {
  const parsed = verifyOAuthState<{
    tenantId: string;
    workspaceId: string;
    platform: 'facebook' | 'instagram';
  }>(params.state);

  const appId = process.env.META_APP_ID?.trim() || '';
  const appSecret = process.env.META_APP_SECRET?.trim() || '';
  if (!appId || !appSecret) {
    throw new AppError(
      'META_APP_ID and META_APP_SECRET must be configured for Meta OAuth',
      400,
      'VALIDATION_ERROR',
    );
  }

  const backendBase = (
    process.env.BACKEND_URL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim() ||
    `http://localhost:${Number(process.env.PORT) || 5000}`
  ).replace(/\/+$/, '');
  const redirectUri = `${backendBase}/api/v1/channels/callback/${params.platform}`;
  const version = process.env.META_GRAPH_API_VERSION?.trim() || 'v21.0';

  const tokenUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
  tokenUrl.searchParams.set('client_id', appId);
  tokenUrl.searchParams.set('client_secret', appSecret);
  tokenUrl.searchParams.set('redirect_uri', redirectUri);
  tokenUrl.searchParams.set('code', params.code);

  const tokenRes = await fetch(tokenUrl.toString());
  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    error?: { message?: string };
  };
  if (!tokenRes.ok || !tokenData.access_token) {
    throw new AppError(
      tokenData.error?.message || 'Failed to exchange Meta OAuth code',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  let userAccessToken = tokenData.access_token;
  try {
    const longLivedUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
    longLivedUrl.searchParams.set('grant_type', 'fb_exchange_token');
    longLivedUrl.searchParams.set('client_id', appId);
    longLivedUrl.searchParams.set('client_secret', appSecret);
    longLivedUrl.searchParams.set('fb_exchange_token', tokenData.access_token);
    const longRes = await fetch(longLivedUrl.toString());
    if (longRes.ok) {
      const longData = (await longRes.json()) as { access_token?: string };
      if (longData.access_token) {
        userAccessToken = longData.access_token;
      }
    }
  } catch {
    // Keep short-lived token fallback if long-lived exchange fails
  }

  const accountsUrl = `https://graph.facebook.com/${version}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name}&limit=100&access_token=${encodeURIComponent(
    userAccessToken,
  )}`;
  const accountsRes = await fetch(accountsUrl);
  const accountsData = (await accountsRes.json()) as {
    data?: Array<{
      id: string;
      name?: string;
      access_token?: string;
      instagram_business_account?: {
        id: string;
        username?: string;
        name?: string;
      };
    }>;
  };

  let connectedCount = 0;
  for (const page of accountsData.data || []) {
    if (!page.access_token) continue;
    try {
      if (params.platform === 'facebook') {
        await connectChannel({
          tenantId: parsed.tenantId,
          workspaceId: parsed.workspaceId,
          platform: 'facebook',
          externalAccountId: page.id,
          displayName: page.name || page.id,
          accessToken: page.access_token,
        });
        connectedCount += 1;

        // Subscribe page to feed & messages webhooks best-effort
        try {
          await fetch(
            `https://graph.facebook.com/${version}/${encodeURIComponent(page.id)}/subscribed_apps`,
            {
              method: 'POST',
              body: new URLSearchParams({
                subscribed_fields: 'feed,messages',
                access_token: page.access_token,
              }),
            },
          );
        } catch {
          // Non-blocking: user can also subscribe manually if needed
        }
      } else if (page.instagram_business_account?.id) {
        const ig = page.instagram_business_account;
        await connectChannel({
          tenantId: parsed.tenantId,
          workspaceId: parsed.workspaceId,
          platform: 'instagram',
          externalAccountId: ig.id,
          displayName: ig.username ? `@${ig.username}` : ig.name || ig.id,
          accessToken: page.access_token,
        });
        connectedCount += 1;
      }
    } catch (err) {
      // Stop on channel quota limits while keeping previously connected/refreshed pages
      if (err instanceof AppError && err.code === 'QUOTA_EXCEEDED') {
        break;
      }
      throw err;
    }
  }

  const frontendBase = getAllowedOrigins()[0] || 'http://localhost:3000';
  return {
    redirectUrl: `${frontendBase}/settings/channels?oauth=${params.platform}&connected=${connectedCount}`,
    connectedCount,
  };
}

/**
 * Generates LinkedIn, Pinterest, TikTok (PKCE), or X (PKCE) OAuth 2.0 authorization URL.
 */
export async function buildSocialOAuthAuthorizeUrl(params: {
  tenantId: string;
  workspaceId: string;
  platform: SocialPlatform;
}): Promise<{ authorizeUrl: string }> {
  if (params.platform === 'facebook' || params.platform === 'instagram') {
    return buildMetaOAuthAuthorizeUrl({
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      platform: params.platform,
    });
  }

  if (!mongoose.Types.ObjectId.isValid(params.workspaceId)) {
    throw new AppError('Invalid workspaceId', 400, 'VALIDATION_ERROR');
  }
  const ws = await WorkspaceConfig.findOne({
    _id: params.workspaceId,
    tenantId: params.tenantId,
  });
  if (!ws) {
    throw new AppError('Workspace not found', 404, 'NOT_FOUND');
  }

  await assertChannelQuotaAvailable(params.tenantId, params.platform);

  const backendBase = (
    process.env.BACKEND_URL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim() ||
    `http://localhost:${Number(process.env.PORT) || 5000}`
  ).replace(/\/+$/, '');
  const redirectUri = `${backendBase}/api/v1/channels/callback/${params.platform}`;

  if (params.platform === 'linkedin') {
    const clientId = process.env.LINKEDIN_CLIENT_ID?.trim() || '';
    if (!clientId) {
      throw new AppError(
        'LINKEDIN_CLIENT_ID is not configured in backend/.env. Use direct token connection or configure LinkedIn OAuth.',
        400,
        'VALIDATION_ERROR',
      );
    }
    const state = signOAuthState({
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      platform: 'linkedin',
      exp: Date.now() + 15 * 60 * 1000,
    });
    const customScope = process.env.LINKEDIN_OAUTH_SCOPES?.trim();
    const includeOrgScopes = process.env.LINKEDIN_INCLUDE_ORG_SCOPES === 'true';
    const linkedInScope =
      customScope ||
      (includeOrgScopes
        ? 'openid profile email w_member_social w_organization_social r_organization_social'
        : 'openid profile email w_member_social');

    const url = new URL('https://www.linkedin.com/oauth/v2/authorization');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', linkedInScope);
    url.searchParams.set('state', state);
    return { authorizeUrl: url.toString() };
  }

  if (params.platform === 'pinterest') {
    const clientId = process.env.PINTEREST_CLIENT_ID?.trim() || '';
    if (!clientId) {
      throw new AppError(
        'PINTEREST_CLIENT_ID is not configured in backend/.env. Use direct token connection or configure Pinterest OAuth.',
        400,
        'VALIDATION_ERROR',
      );
    }
    const state = signOAuthState({
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      platform: 'pinterest',
      exp: Date.now() + 15 * 60 * 1000,
    });
    const url = new URL('https://www.pinterest.com/oauth/');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', 'boards:read,pins:read,pins:write,user_accounts:read');
    url.searchParams.set('state', state);
    return { authorizeUrl: url.toString() };
  }

  if (params.platform === 'tiktok') {
    const clientKey = process.env.TIKTOK_CLIENT_KEY?.trim() || '';
    if (!clientKey) {
      throw new AppError(
        'TIKTOK_CLIENT_KEY is not configured in backend/.env. Use direct token connection or configure TikTok OAuth.',
        400,
        'VALIDATION_ERROR',
      );
    }
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('hex');
    const state = signOAuthState({
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      platform: 'tiktok',
      codeVerifier,
      exp: Date.now() + 15 * 60 * 1000,
    });
    const url = new URL('https://www.tiktok.com/v2/auth/authorize/');
    url.searchParams.set('client_key', clientKey);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', 'user.info.basic,video.publish,video.upload');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return { authorizeUrl: url.toString() };
  }

  // X (Twitter) OAuth 2.0 PKCE
  const xClientId = process.env.X_CLIENT_ID?.trim() || '';
  if (!xClientId) {
    throw new AppError(
      'X_CLIENT_ID is not configured in backend/.env. Use direct token connection or configure X OAuth.',
      400,
      'VALIDATION_ERROR',
    );
  }
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  const state = signOAuthState({
    tenantId: params.tenantId,
    workspaceId: params.workspaceId,
    platform: 'x',
    codeVerifier,
    exp: Date.now() + 15 * 60 * 1000,
  });

  const url = new URL('https://twitter.com/i/oauth2/authorize');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', xClientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', 'tweet.read tweet.write users.read dm.write offline.access');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return { authorizeUrl: url.toString() };
}

/**
 * Handles OAuth callback for `linkedin`, `pinterest`, `tiktok`, and `x` channels.
 */
export async function handleExternalSocialOAuthCallback(params: {
  platform: 'linkedin' | 'pinterest' | 'tiktok' | 'x';
  code: string;
  state: string;
}): Promise<{ redirectUrl: string }> {
  const parsed = verifyOAuthState<{
    tenantId: string;
    workspaceId: string;
    platform: 'linkedin' | 'pinterest' | 'tiktok' | 'x';
    codeVerifier?: string;
  }>(params.state);

  const backendBase = (
    process.env.BACKEND_URL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim() ||
    `http://localhost:${Number(process.env.PORT) || 5000}`
  ).replace(/\/+$/, '');
  const redirectUri = `${backendBase}/api/v1/channels/callback/${params.platform}`;
  const frontendBase = getAllowedOrigins()[0] || 'http://localhost:3000';

  if (params.platform === 'linkedin') {
    const clientId = process.env.LINKEDIN_CLIENT_ID?.trim() || '';
    const clientSecret = process.env.LINKEDIN_CLIENT_SECRET?.trim() || '';
    if (!clientId || !clientSecret) {
      throw new AppError('LinkedIn OAuth credentials not configured', 400, 'VALIDATION_ERROR');
    }

    const tokenRes = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
    };
    if (!tokenRes.ok || !tokenJson.access_token) {
      throw new AppError('LinkedIn OAuth token exchange failed', 502, 'UPSTREAM_PROVIDER_ERROR');
    }

    const userRes = await fetch('https://api.linkedin.com/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    const userJson = (await userRes.json()) as { sub?: string; name?: string };
    const authorUrn = userJson.sub ? `urn:li:person:${userJson.sub}` : 'urn:li:person:me';

    await connectChannel({
      tenantId: parsed.tenantId,
      workspaceId: parsed.workspaceId,
      platform: 'linkedin',
      externalAccountId: authorUrn,
      displayName: userJson.name || 'LinkedIn Profile',
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token,
    });

    return { redirectUrl: `${frontendBase}/settings/channels?oauth=linkedin&connected=1` };
  }

  if (params.platform === 'pinterest') {
    const clientId = process.env.PINTEREST_CLIENT_ID?.trim() || '';
    const clientSecret = process.env.PINTEREST_CLIENT_SECRET?.trim() || '';
    if (!clientId || !clientSecret) {
      throw new AppError('Pinterest OAuth credentials not configured', 400, 'VALIDATION_ERROR');
    }

    const tokenRes = await fetch('https://api.pinterest.com/v5/oauth/token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: redirectUri,
      }),
    });
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
    };
    if (!tokenRes.ok || !tokenJson.access_token) {
      throw new AppError('Pinterest OAuth token exchange failed', 502, 'UPSTREAM_PROVIDER_ERROR');
    }

    const boardsRes = await fetch('https://api.pinterest.com/v5/boards?page_size=5', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    const boardsJson = (await boardsRes.json()) as {
      items?: Array<{ id?: string; name?: string }>;
    };
    const firstBoard = boardsJson.items?.[0];
    if (!firstBoard?.id) {
      throw new AppError(
        'Pinterest account has no boards. Create a board first or connect manually by Board ID.',
        400,
        'VALIDATION_ERROR',
      );
    }

    await connectChannel({
      tenantId: parsed.tenantId,
      workspaceId: parsed.workspaceId,
      platform: 'pinterest',
      externalAccountId: firstBoard.id,
      displayName: firstBoard.name || firstBoard.id,
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token,
    });

    return { redirectUrl: `${frontendBase}/settings/channels?oauth=pinterest&connected=1` };
  }

  if (params.platform === 'tiktok') {
    const clientKey = process.env.TIKTOK_CLIENT_KEY?.trim() || '';
    const clientSecret = process.env.TIKTOK_CLIENT_SECRET?.trim() || '';
    if (!clientKey || !clientSecret) {
      throw new AppError('TikTok OAuth credentials not configured', 400, 'VALIDATION_ERROR');
    }

    const tokenRes = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_key: clientKey,
        client_secret: clientSecret,
        code: params.code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
        code_verifier: parsed.codeVerifier || '',
      }),
    });
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      open_id?: string;
    };
    if (!tokenRes.ok || !tokenJson.access_token) {
      throw new AppError('TikTok OAuth token exchange failed', 502, 'UPSTREAM_PROVIDER_ERROR');
    }

    const userRes = await fetch(
      'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name',
      { headers: { Authorization: `Bearer ${tokenJson.access_token}` } },
    );
    const userJson = (await userRes.json()) as {
      data?: { user?: { open_id?: string; display_name?: string } };
    };
    const openId = userJson.data?.user?.open_id || tokenJson.open_id || 'tiktok-account';

    await connectChannel({
      tenantId: parsed.tenantId,
      workspaceId: parsed.workspaceId,
      platform: 'tiktok',
      externalAccountId: openId,
      displayName: userJson.data?.user?.display_name || openId,
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token,
    });

    return { redirectUrl: `${frontendBase}/settings/channels?oauth=tiktok&connected=1` };
  }

  // X (Twitter) OAuth 2.0 PKCE exchange
  const xClientId = process.env.X_CLIENT_ID?.trim() || '';
  const xClientSecret = process.env.X_CLIENT_SECRET?.trim() || '';
  if (!xClientId) {
    throw new AppError('X_CLIENT_ID not configured', 400, 'VALIDATION_ERROR');
  }
  const basicAuth = xClientSecret
    ? `Basic ${Buffer.from(`${xClientId}:${xClientSecret}`).toString('base64')}`
    : '';
  const tokenRes = await fetch('https://api.twitter.com/2/oauth2/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(basicAuth ? { Authorization: basicAuth } : {}),
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: redirectUri,
      client_id: xClientId,
      code_verifier: parsed.codeVerifier || '',
    }),
  });
  const tokenJson = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
  };
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new AppError('X OAuth token exchange failed', 502, 'UPSTREAM_PROVIDER_ERROR');
  }

  const meRes = await fetch('https://api.twitter.com/2/users/me', {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
  });
  const meJson = (await meRes.json()) as {
    data?: { id?: string; username?: string; name?: string };
  };
  const xUserId = meJson.data?.id || 'x-account';
  await connectChannel({
    tenantId: parsed.tenantId,
    workspaceId: parsed.workspaceId,
    platform: 'x',
    externalAccountId: xUserId,
    displayName: meJson.data?.username
      ? `@${meJson.data.username}`
      : meJson.data?.name || xUserId,
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token,
  });

  return { redirectUrl: `${frontendBase}/settings/channels?oauth=x&connected=1` };
}

/**
 * Keeps legacy `WorkspaceConfig.fbPageId` synced into `SocialChannel(platform: 'facebook')`.
 */
export async function syncLegacyFacebookChannelFromWorkspace(
  workspace: IWorkspaceConfig,
): Promise<ISocialChannel | null> {
  const pageId = workspace.fbPageId?.trim();
  const tenantId = workspace.tenantId?.trim();
  if (!pageId || !tenantId) return null;

  const workspaceId = workspace._id.toString();
  const existing = await SocialChannel.findOne({
    tenantId,
    platform: 'facebook',
    externalAccountId: pageId,
  });

  if (existing) {
    existing.displayName = workspace.name || existing.displayName || pageId;
    if (workspace.fbPageAccessToken) {
      existing.encryptedAccessToken = workspace.fbPageAccessToken;
    }
    if (workspace.webhookVerifyToken) {
      existing.webhookVerifyToken = workspace.webhookVerifyToken;
    }
    existing.autoPostEnabled = workspace.autoPostEnabled;
    existing.autoCommentReplyEnabled = workspace.autoCommentReplyEnabled;
    existing.autoInboxReplyEnabled = workspace.autoInboxReplyEnabled;
    existing.status = 'connected';
    await existing.save();
    return existing;
  }

  return SocialChannel.create({
    tenantId,
    workspaceId,
    platform: 'facebook',
    externalAccountId: pageId,
    displayName: workspace.name || pageId,
    encryptedAccessToken: workspace.fbPageAccessToken || '',
    webhookVerifyToken: workspace.webhookVerifyToken || '',
    autoPostEnabled: workspace.autoPostEnabled,
    autoCommentReplyEnabled: workspace.autoCommentReplyEnabled,
    autoInboxReplyEnabled: workspace.autoInboxReplyEnabled,
    status: 'connected',
  });
}

/**
 * Startup migration helper: creates `SocialChannel` rows from existing `WorkspaceConfig` Facebook setups.
 */
export async function backfillSocialChannelsFromWorkspaces(): Promise<void> {
  const workspaces = await WorkspaceConfig.find({
    tenantId: { $gt: '' },
    fbPageId: { $gt: '' },
  });
  for (const ws of workspaces) {
    await syncLegacyFacebookChannelFromWorkspace(ws);
  }
}

/**
 * Marks a channel as `token_expired` when an upstream OAuth token fails with 401/190.
 */
export async function markChannelTokenExpiredIfAuthError(
  channelId: string,
  err: unknown,
): Promise<void> {
  const msg = err instanceof Error ? err.message : String(err);
  const statusCode =
    err && typeof err === 'object' && 'statusCode' in err
      ? Number((err as { statusCode?: unknown }).statusCode)
      : 0;

  if (
    statusCode === 401 ||
    msg.includes('Error validating access token') ||
    msg.includes('Session has expired') ||
    msg.includes('code 190')
  ) {
    await SocialChannel.findByIdAndUpdate(channelId, {
      $set: { status: 'token_expired' },
    });
  }
}

export function getDecryptedChannelToken(channel: ISocialChannel): string {
  return decryptSecret(channel.encryptedAccessToken);
}
