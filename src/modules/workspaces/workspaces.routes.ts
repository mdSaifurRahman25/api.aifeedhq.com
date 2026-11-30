import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import {
  createWorkspaceHandler,
  deleteWorkspaceHandler,
  getLegacyWorkspaceHandler,
  listWorkspacesHandler,
  saveLegacyWorkspaceHandler,
  updateWorkspaceHandler,
} from './workspaces.controller.js';

export const workspacesRouter = Router();
export const legacyWorkspaceRouter = Router();

workspacesRouter.use(requireAuth);
legacyWorkspaceRouter.use(requireAuth);

workspacesRouter.get('/', listWorkspacesHandler);
workspacesRouter.post('/', createWorkspaceHandler);
workspacesRouter.put('/:id', updateWorkspaceHandler);
workspacesRouter.delete('/:id', deleteWorkspaceHandler);

// Backward-compatible single-workspace endpoints (/api/workspace)
legacyWorkspaceRouter.get('/', getLegacyWorkspaceHandler);
legacyWorkspaceRouter.put('/', saveLegacyWorkspaceHandler);
