import { Router } from 'express';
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
  updateWorkspaceHandler,
  uploadWorkspaceVoiceHandler,
} from './workspaces.controller.js';

export const workspacesRouter = Router();
export const legacyWorkspaceRouter = Router();

workspacesRouter.use(requireAuth, requireTenantContext);
legacyWorkspaceRouter.use(requireAuth, requireTenantContext);

workspacesRouter.get('/', listWorkspacesHandler);
workspacesRouter.get('/voice-catalog', listWorkspaceVoiceCatalogHandler);
workspacesRouter.post(
  '/brain/generate',
  requireTenantRole(['TENANT_ADMIN']),
  generateWorkspaceAiBrainHandler,
);
workspacesRouter.post('/', requireTenantRole(['TENANT_ADMIN']), createWorkspaceHandler);
workspacesRouter.put('/:id', requireTenantRole(['TENANT_ADMIN']), updateWorkspaceHandler);
workspacesRouter.post(
  '/:id/voice',
  requireTenantRole(['TENANT_ADMIN']),
  uploadWorkspaceVoiceHandler,
);
workspacesRouter.post(
  '/:id/voice/preview',
  requireTenantRole(['TENANT_ADMIN']),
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
