import { Request, Response } from 'express';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { extractRequestTimeZone } from '../../core/timezone.js';
import {
  resolveTenantWorkspace,
  resolveWorkspaceBrainContent,
  resolveWorkspaceEffectiveTimeZone,
  resolveWorkspaceGoogleIds,
} from '../workspaces/workspaces.service.js';
import { invalidateBrainCache } from './brain.service.js';
import { serializeBrainResponse, serializeSheetPreview } from './google.view.js';
import { getSheetRows } from './sheets.service.js';

function extractWorkspaceId(req: Request): string | undefined {
  if (typeof req.query.workspaceId === 'string' && req.query.workspaceId.trim()) {
    return req.query.workspaceId.trim();
  }
  const body = req.body as { workspaceId?: unknown } | undefined;
  if (body && typeof body.workspaceId === 'string' && body.workspaceId.trim()) {
    return body.workspaceId.trim();
  }
  return undefined;
}

export async function getBrainHandler(req: Request, res: Response): Promise<void> {
  try {
    const workspace = await resolveTenantWorkspace(
      req.tenant!.id,
      extractWorkspaceId(req),
    );
    const brain = await resolveWorkspaceBrainContent(workspace, {
      tenantId: req.tenant!.id,
    });
    sendApiSuccess(req, res, serializeBrainResponse(brain));
  } catch (err) {
    sendControllerError(res, err, 'Failed to fetch AI Brain');
  }
}

export async function refreshBrainHandler(req: Request, res: Response): Promise<void> {
  try {
    const workspace = await resolveTenantWorkspace(
      req.tenant!.id,
      extractWorkspaceId(req),
    );
    if (workspace?.aiBrainSource !== 'in_app') {
      const { googleDocBrainId } = await resolveWorkspaceGoogleIds(
        req.tenant!.id,
        extractWorkspaceId(req),
      );
      await invalidateBrainCache(googleDocBrainId, req.tenant!.id);
    }
    const brain = await resolveWorkspaceBrainContent(workspace, {
      forceRefresh: true,
      tenantId: req.tenant!.id,
    });
    sendApiSuccess(req, res, serializeBrainResponse(brain, true));
  } catch (err) {
    sendControllerError(res, err, 'Failed to refresh AI Brain');
  }
}

export async function previewSheetsHandler(req: Request, res: Response): Promise<void> {
  try {
    const wsId = extractWorkspaceId(req);
    const [{ googleSheetId }, workspace] = await Promise.all([
      resolveWorkspaceGoogleIds(req.tenant!.id, wsId),
      resolveTenantWorkspace(req.tenant!.id, wsId),
    ]);
    const timeZone = await resolveWorkspaceEffectiveTimeZone(
      workspace,
      extractRequestTimeZone(req),
    );
    const sheet = await getSheetRows(googleSheetId, undefined, timeZone);
    sendApiSuccess(req, res, serializeSheetPreview(sheet, timeZone));
  } catch (err) {
    sendControllerError(res, err, 'Failed to read Google Sheet rows');
  }
}
