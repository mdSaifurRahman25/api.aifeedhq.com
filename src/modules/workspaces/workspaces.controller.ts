import { Request, Response } from 'express';
import { sendControllerError } from '../../core/errors.js';
import {
  createWorkspace,
  deleteWorkspace,
  listUserWorkspaces,
  resolveUserWorkspace,
  updateWorkspace,
  upsertLegacyWorkspace,
  WorkspaceInputBody,
} from './workspaces.service.js';
import { serializeWorkspace, serializeWorkspaces } from './workspaces.view.js';

export async function listWorkspacesHandler(req: Request, res: Response): Promise<void> {
  try {
    const configs = await listUserWorkspaces(req.auth!.user.id);
    res.json(serializeWorkspaces(configs));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load workspaces');
  }
}

export async function createWorkspaceHandler(req: Request, res: Response): Promise<void> {
  try {
    const created = await createWorkspace(
      req.auth!.user.id,
      req.body as WorkspaceInputBody,
    );
    res.status(201).json({ workspace: serializeWorkspace(created) });
  } catch (err) {
    sendControllerError(res, err, 'Failed to create workspace');
  }
}

export async function updateWorkspaceHandler(req: Request, res: Response): Promise<void> {
  try {
    const updated = await updateWorkspace(
      req.auth!.user.id,
      String(req.params.id || ''),
      req.body as WorkspaceInputBody,
    );
    res.json({ workspace: serializeWorkspace(updated) });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update workspace');
  }
}

export async function deleteWorkspaceHandler(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id || '');
    await deleteWorkspace(req.auth!.user.id, id);
    res.json({ deleted: true, id });
  } catch (err) {
    sendControllerError(res, err, 'Failed to delete workspace');
  }
}

export async function getLegacyWorkspaceHandler(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const config = await resolveUserWorkspace(req.auth!.user.id, workspaceId);
    res.json({ workspace: serializeWorkspace(config) });
  } catch (err) {
    sendControllerError(res, err, 'Failed to load workspace config');
  }
}

export async function saveLegacyWorkspaceHandler(req: Request, res: Response): Promise<void> {
  try {
    const updated = await upsertLegacyWorkspace(
      req.auth!.user.id,
      req.body as WorkspaceInputBody,
    );
    res.json({ workspace: serializeWorkspace(updated) });
  } catch (err) {
    sendControllerError(res, err, 'Failed to save workspace config');
  }
}
