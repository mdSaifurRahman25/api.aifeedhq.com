import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import {
  createTenantHandler,
  inviteTenantMemberHandler,
  listTenantMembersHandler,
  listTenantsHandler,
  removeTenantMemberHandler,
  updateTenantMemberRoleHandler,
} from './tenants.controller.js';

export const tenantsRouter = Router();

tenantsRouter.use(requireAuth);

tenantsRouter.get('/', listTenantsHandler);
tenantsRouter.post('/', createTenantHandler);
tenantsRouter.get('/:tenantId/members', listTenantMembersHandler);
tenantsRouter.post('/:tenantId/members', inviteTenantMemberHandler);
tenantsRouter.patch('/:tenantId/members/:memberId', updateTenantMemberRoleHandler);
tenantsRouter.delete('/:tenantId/members/:memberId', removeTenantMemberHandler);
