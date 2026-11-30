import { Router } from 'express';
import { requireTenantRole } from '../../middleware/rbac.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  connectChannelHandler,
  disconnectChannelHandler,
  listChannelsHandler,
  oauthCallbackHandler,
  startOAuthHandler,
  updateChannelHandler,
} from './channels.controller.js';

export const channelsRouter = Router();

// Public OAuth callback verified via HMAC-signed state parameter
channelsRouter.get('/callback/:platform', oauthCallbackHandler);

channelsRouter.get('/', requireAuth, requireTenantContext, listChannelsHandler);
channelsRouter.get(
  '/oauth/:platform',
  requireAuth,
  requireTenantContext,
  requireTenantRole(['TENANT_ADMIN']),
  startOAuthHandler,
);
channelsRouter.post(
  '/connect/:platform',
  requireAuth,
  requireTenantContext,
  requireTenantRole(['TENANT_ADMIN']),
  connectChannelHandler,
);
channelsRouter.patch(
  '/:channelId',
  requireAuth,
  requireTenantContext,
  requireTenantRole(['TENANT_ADMIN']),
  updateChannelHandler,
);
channelsRouter.delete(
  '/:channelId',
  requireAuth,
  requireTenantContext,
  requireTenantRole(['TENANT_ADMIN']),
  disconnectChannelHandler,
);
