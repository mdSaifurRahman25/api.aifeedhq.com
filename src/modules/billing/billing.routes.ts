import { Router } from 'express';
import { rateLimitByTenant } from '../../middleware/rateLimit.js';
import { requireTenantRole } from '../../middleware/rbac.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireTenantContext } from '../../middleware/requireTenant.js';
import {
  createCheckoutHandler,
  createPortalHandler,
  epsCallbackHandler,
  epsIpnHandler,
  getBillingSummaryHandler,
  getCreditsOverviewHandler,
  kelviqWebhookHandler,
  listPlansHandler,
  stripeWebhookHandler,
  validateCouponHandler,
  verifyEpsPaymentHandler,
  verifyKelviqPaymentHandler,
} from './billing.controller.js';

export const billingRouter = Router();

// Public pricing catalog & payment gateway callbacks/webhooks
billingRouter.get('/plans', listPlansHandler);
billingRouter.get('/eps/callback', epsCallbackHandler);
billingRouter.post('/eps/callback', epsCallbackHandler);
billingRouter.post('/eps/ipn', epsIpnHandler);
billingRouter.post('/kelviq/webhook', kelviqWebhookHandler);
billingRouter.post('/stripe/webhook', stripeWebhookHandler);

// Authenticated tenant billing routes
billingRouter.get(
  '/summary',
  requireAuth,
  requireTenantContext,
  getBillingSummaryHandler,
);
billingRouter.get(
  '/credits',
  requireAuth,
  requireTenantContext,
  getCreditsOverviewHandler,
);
billingRouter.post(
  '/coupons/validate',
  requireAuth,
  requireTenantContext,
  rateLimitByTenant({ keyPrefix: 'billing-coupon', limit: 20, windowSeconds: 60 }),
  validateCouponHandler,
);
billingRouter.post(
  '/checkout',
  requireAuth,
  requireTenantContext,
  requireTenantRole(['TENANT_ADMIN']),
  rateLimitByTenant({ keyPrefix: 'billing-checkout', limit: 20, windowSeconds: 60 }),
  createCheckoutHandler,
);
billingRouter.post(
  '/portal',
  requireAuth,
  requireTenantContext,
  requireTenantRole(['TENANT_ADMIN']),
  createPortalHandler,
);
billingRouter.post(
  '/eps/verify',
  requireAuth,
  requireTenantContext,
  requireTenantRole(['TENANT_ADMIN']),
  rateLimitByTenant({ keyPrefix: 'billing-eps-verify', limit: 20, windowSeconds: 60 }),
  verifyEpsPaymentHandler,
);
billingRouter.post(
  '/kelviq/verify',
  requireAuth,
  requireTenantContext,
  requireTenantRole(['TENANT_ADMIN']),
  rateLimitByTenant({ keyPrefix: 'billing-kelviq-verify', limit: 20, windowSeconds: 60 }),
  verifyKelviqPaymentHandler,
);
