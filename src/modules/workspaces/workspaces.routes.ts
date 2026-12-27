import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireTenantRole } from '../../middleware/rbac.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  clearWorkspaceVoiceHandler,
  createWorkspaceHandler,
  deleteWorkspaceHandler,
  generateWorkspaceAiBrainHandler,
  getLegacyWorkspaceHandler,
  listWorkspacesHandler,
  listWorkspaceVoiceCatalogHandler,
  previewWorkspaceVoiceHandler,
  saveLegacyWorkspaceHandler,
  serveWorkspaceVoiceSampleHandler,
  updateWorkspaceHandler,
  uploadWorkspaceVoiceHandler,
} from './workspaces.controller.js';

export const workspacesRouter = Router();
export const legacyWorkspaceRouter = Router();

// Public media endpoint so HTML <audio src="..."> elements can play persistent workspace voice samples across deploys
workspacesRouter.get('/:id/voice/sample', serveWorkspaceVoiceSampleHandler);

workspacesRouter.use(requireAuth, requireTenantContext);
legacyWorkspaceRouter.use(requireAuth, requireTenantContext);

workspacesRouter.get('/', listWorkspacesHandler);
workspacesRouter.get('/voice-catalog', listWorkspaceVoiceCatalogHandler);
workspacesRouter.post(
  '/brain/generate',
  requireTenantRole(['TENANT_ADMIN']),
  rateLimitByTenant({ keyPrefix: 'ws-brain-gen', limit: 15, windowSeconds: 60 }),
  generateWorkspaceAiBrainHandler,
);
workspacesRouter.post('/', requireTenantRole(['TENANT_ADMIN']), createWorkspaceHandler);
workspacesRouter.put('/:id', requireTenantRole(['TENANT_ADMIN']), updateWorkspaceHandler);
workspacesRouter.post(
  '/:id/voice',
  requireTenantRole(['TENANT_ADMIN']),
  rateLimitByTenant({ keyPrefix: 'ws-voice-up', limit: 10, windowSeconds: 60 }),
  uploadWorkspaceVoiceHandler,
);
workspacesRouter.post(
  '/:id/voice/preview',
  requireTenantRole(['TENANT_ADMIN']),
  rateLimitByTenant({ keyPrefix: 'ws-voice-prev', limit: 15, windowSeconds: 60 }),
  previewWorkspaceVoiceHandler,
);
workspacesRouter.delete(
  '/:id/voice',
  requireTenantRole(['TENANT_ADMIN']),
  clearWorkspaceVoiceHandler,
);
workspacesRouter.delete(
  '/:id',
  requireTenantRole(['TENANT_ADMIN']),
  deleteWorkspaceHandler,
);

// Backward-compatible single-workspace endpoints (/api/workspace)
legacyWorkspaceRouter.get('/', getLegacyWorkspaceHandler);
legacyWorkspaceRouter.put(
  '/',
  requireTenantRole(['TENANT_ADMIN']),
  saveLegacyWorkspaceHandler,
);
