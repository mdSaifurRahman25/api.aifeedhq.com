import { Request, Response } from 'express';
import { sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { AiBrainDraftInput, generateAiBrainDraft } from '../content/textGenerator.service.js';
import { listCustomerPlatformVoices } from '../content/tts.service.js';
import {
  clearWorkspaceBrandVoice,
  createWorkspace,
  deleteWorkspace,
  getWorkspaceVoiceSampleBinary,
  listTenantWorkspaces,
  previewWorkspaceVoice,
  resolveTenantWorkspace,
  updateWorkspace,
  uploadWorkspaceBrandVoice,
  upsertLegacyWorkspace,
  WorkspaceInputBody,
  WorkspaceVoicePreviewBody,
  WorkspaceVoiceUploadBody,
} from './workspaces.service.js';
import { serializeWorkspace, serializeWorkspaces } from './workspaces.view.js';

function extractRequestOrigin(req: Request): string | undefined {
  const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  if (!host) return undefined;
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  return `${proto}://${host}`;
}

export async function listWorkspacesHandler(req: Request, res: Response): Promise<void> {
  try {
    const configs = await listTenantWorkspaces(req.tenant!.id, extractRequestOrigin(req));
    sendApiSuccess(req, res, serializeWorkspaces(configs));
  } catch (err) {
    sendControllerError(res, err, 'Failed to load workspaces');
  }
}

export async function createWorkspaceHandler(req: Request, res: Response): Promise<void> {
  try {
    const created = await createWorkspace(
      req.tenant!.id,
      req.auth!.user.id,
      req.body as WorkspaceInputBody,
    );
    sendApiSuccess(req, res, { workspace: serializeWorkspace(created) }, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to create workspace');
  }
}

export async function updateWorkspaceHandler(req: Request, res: Response): Promise<void> {
  try {
    const updated = await updateWorkspace(
      req.tenant!.id,
      String(req.params.id || ''),
      req.body as WorkspaceInputBody,
    );
    sendApiSuccess(req, res, { workspace: serializeWorkspace(updated) });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update workspace');
  }
}

export async function deleteWorkspaceHandler(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id || '');
    await deleteWorkspace(req.tenant!.id, id);
    sendApiSuccess(req, res, { deleted: true, id });
  } catch (err) {
    sendControllerError(res, err, 'Failed to delete workspace');
  }
}

export async function getLegacyWorkspaceHandler(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const config = await resolveTenantWorkspace(req.tenant!.id, workspaceId);
    sendApiSuccess(req, res, { workspace: serializeWorkspace(config) });
  } catch (err) {
    sendControllerError(res, err, 'Failed to load workspace config');
  }
}

export async function saveLegacyWorkspaceHandler(req: Request, res: Response): Promise<void> {
  try {
    const updated = await upsertLegacyWorkspace(
      req.tenant!.id,
      req.auth!.user.id,
      req.body as WorkspaceInputBody,
    );
    sendApiSuccess(req, res, { workspace: serializeWorkspace(updated) });
  } catch (err) {
    sendControllerError(res, err, 'Failed to save workspace config');
  }
}

export async function uploadWorkspaceVoiceHandler(req: Request, res: Response): Promise<void> {
  try {
    const asyncFlag = req.query.async === '1' || req.query.async === 'true';
    const updated = await uploadWorkspaceBrandVoice(
      req.tenant!.id,
      String(req.params.id || ''),
      req.body as WorkspaceVoiceUploadBody,
      { asyncMode: asyncFlag, originHint: extractRequestOrigin(req) },
    );
    sendApiSuccess(
      req,
      res,
      { workspace: serializeWorkspace(updated) },
      updated.voiceStatus === 'training' ? 202 : 200,
    );
  } catch (err) {
    sendControllerError(res, err, 'Failed to train workspace brand voice');
  }
}

export async function serveWorkspaceVoiceSampleHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const idParam = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id || '';
    const { buffer, contentType } = await getWorkspaceVoiceSampleBinary(idParam);
    const total = buffer.byteLength;

    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader(
      'Cache-Control',
      req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache',
    );

    const rangeHeader = req.headers.range;
    if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
      const [startStr, endStr] = rangeHeader.trim().replace(/^bytes=/i, '').split('-');
      let start = startStr ? Number.parseInt(startStr, 10) : 0;
      let end = endStr ? Number.parseInt(endStr, 10) : total - 1;
      if (!startStr && endStr) {
        const suffixLen = Number.parseInt(endStr, 10);
        start = Math.max(0, total - suffixLen);
        end = total - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
        res.setHeader('Content-Range', `bytes */${total}`);
        res.status(416).end();
        return;
      }
      end = Math.min(end, total - 1);
      const chunk = buffer.subarray(start, end + 1);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(chunk.byteLength));
      res.status(206).send(chunk);
      return;
    }

    res.setHeader('Content-Length', String(total));
    res.status(200).send(buffer);
  } catch (err) {
    sendControllerError(res, err, 'Voice sample not found');
  }
}

export async function clearWorkspaceVoiceHandler(req: Request, res: Response): Promise<void> {
  try {
    const updated = await clearWorkspaceBrandVoice(
      req.tenant!.id,
      String(req.params.id || ''),
    );
    sendApiSuccess(req, res, { workspace: serializeWorkspace(updated) });
  } catch (err) {
    sendControllerError(res, err, 'Failed to clear workspace brand voice');
  }
}

export async function listWorkspaceVoiceCatalogHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const catalog = await listCustomerPlatformVoices({ search });
    sendApiSuccess(req, res, catalog);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load voice catalog');
  }
}

export async function previewWorkspaceVoiceHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const result = await previewWorkspaceVoice(
      req.tenant!.id,
      String(req.params.id || ''),
      (req.body || {}) as WorkspaceVoicePreviewBody,
    );
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to generate voice preview');
  }
}

export async function generateWorkspaceAiBrainHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const body = (req.body || {}) as Partial<AiBrainDraftInput>;
    const result = await generateAiBrainDraft({
      brandName: String(body.brandName || ''),
      audience: String(body.audience || ''),
      topics: String(body.topics || ''),
      languageTone: typeof body.languageTone === 'string' ? body.languageTone : undefined,
      avoidRules: typeof body.avoidRules === 'string' ? body.avoidRules : undefined,
      extraNotes: typeof body.extraNotes === 'string' ? body.extraNotes : undefined,
    });
    sendApiSuccess(req, res, {
      draft: result.content,
      provider: result.provider,
      model: result.model,
    });
  } catch (err) {
    sendControllerError(res, err, 'Failed to generate AI Brain draft');
  }
}
