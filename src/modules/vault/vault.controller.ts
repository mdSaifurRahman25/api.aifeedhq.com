import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { BrandAssetType } from './vault.model.js';
import { deleteVaultAsset, getVaultOverview, uploadVaultAsset } from './vault.service.js';

export async function listVaultAssetsHandler(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const overview = await getVaultOverview(req.tenant!.id, workspaceId);
    sendApiSuccess(req, res, overview);
  } catch (err) {
    sendControllerError(res, err, 'Failed to load Brand Asset Vault');
  }
}

export async function uploadVaultAssetHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      type?: BrandAssetType;
      name?: string;
      dataUrl?: string;
    };

    if (
      body.type !== 'logo' &&
      body.type !== 'image' &&
      body.type !== 'broll_video'
    ) {
      throw new AppError(
        'type must be "logo", "image", or "broll_video"',
        400,
        'VALIDATION_ERROR',
      );
    }
    if (!body.dataUrl?.trim()) {
      throw new AppError('dataUrl payload is required', 400, 'VALIDATION_ERROR');
    }

    const asset = await uploadVaultAsset({
      tenantId: req.tenant!.id,
      workspaceId: body.workspaceId,
      type: body.type,
      name: body.name || 'Brand Asset',
      dataUrl: body.dataUrl,
    });

    sendApiSuccess(
      req,
      res,
      {
        asset: {
          id: asset._id.toString(),
          workspaceId: asset.workspaceId,
          type: asset.type,
          name: asset.name,
          mimeType: asset.mimeType,
          sizeBytes: asset.sizeBytes,
          durationSec: asset.durationSec,
          mediaUrl: asset.mediaUrl,
          createdAt: asset.createdAt,
        },
      },
      201,
    );
  } catch (err) {
    sendControllerError(res, err, 'Failed to upload asset to Brand Vault');
  }
}

export async function deleteVaultAssetHandler(req: Request, res: Response): Promise<void> {
  try {
    const assetId = String(req.params.assetId || '');
    await deleteVaultAsset(req.tenant!.id, assetId);
    sendApiSuccess(req, res, { deleted: true });
  } catch (err) {
    sendControllerError(res, err, 'Failed to delete brand asset');
  }
}
