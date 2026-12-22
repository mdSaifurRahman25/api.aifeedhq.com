import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  deleteVaultAssetHandler,
  listVaultAssetsHandler,
  uploadVaultAssetHandler,
} from './vault.controller.js';

export const vaultRouter = Router();

vaultRouter.use(requireAuth, requireTenantContext);

vaultRouter.get('/assets', listVaultAssetsHandler);
vaultRouter.post(
  '/assets',
  rateLimitByTenant({ keyPrefix: 'vault-upload', limit: 20, windowSeconds: 60 }),
  uploadVaultAssetHandler,
);
vaultRouter.delete('/assets/:assetId', deleteVaultAssetHandler);
