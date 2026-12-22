import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  captureReferralHandler,
  getAffiliateOverviewHandler,
  joinAffiliateHandler,
  requestWithdrawalHandler,
} from './affiliate.controller.js';

export const affiliateRouter = Router();

affiliateRouter.use(requireAuth, requireTenantContext);

affiliateRouter.get('/overview', getAffiliateOverviewHandler);
affiliateRouter.post(
  '/join',
  rateLimitByTenant({ keyPrefix: 'affiliate-join', limit: 10, windowSeconds: 60 }),
  joinAffiliateHandler,
);
affiliateRouter.post('/referral/capture', captureReferralHandler);
affiliateRouter.post(
  '/withdrawals',
  rateLimitByTenant({ keyPrefix: 'affiliate-withdraw', limit: 10, windowSeconds: 60 }),
  requestWithdrawalHandler,
);
