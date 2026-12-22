import { Router } from 'express';
import { requirePlatformRole } from '../../middleware/rbac.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import {
  adminGrantAiCreditsHandler,
  createCouponAdminHandler,
  getAdminCostSummaryHandler,
  getAiSettingsHandler,
  getStorageSummaryHandler,
  getTelegramWebhookAdminHandler,
  getTenantDiagnosticsHandler,
  grantTenantCreditsHandler,
  listAdminTenantsHandler,
  listAffiliatesAdminHandler,
  listAuditLogsHandler,
  listCouponsAdminHandler,
  listPlatformUsersHandler,
  listRecentCreditGrantsHandler,
  listZeoToolVoicesHandler,
  overrideTenantQuotaHandler,
  processWithdrawalAdminHandler,
  retryPostJobHandler,
  runStorageCleanNowHandler,
  setTelegramWebhookAdminHandler,
  testTtsVoiceHandler,
  updateAffiliateAdminHandler,
  updateAiSettingsHandler,
  updateCommissionAdminHandler,
  updateCouponAdminHandler,
  updatePlatformUserRoleHandler,
  updateTenantStatusHandler,
} from './admin.controller.js';

export const adminRouter = Router();

adminRouter.use(requireAuth);
adminRouter.use(requirePlatformRole(['PLATFORM_OPERATOR', 'SUPER_ADMIN']));

// Support & Operator read/retry & credit grant endpoints
adminRouter.get('/tenants', listAdminTenantsHandler);
adminRouter.get('/tenants/:tenantId/diagnostics', getTenantDiagnosticsHandler);
adminRouter.post('/posts/:postLogId/retry', retryPostJobHandler);
adminRouter.get('/credits/grants', listRecentCreditGrantsHandler);
adminRouter.post('/credits/grant', grantTenantCreditsHandler);
adminRouter.post('/tenants/:tenantId/credits/grant', grantTenantCreditsHandler);

// SUPER_ADMIN-only mutations & audit logs
adminRouter.patch(
  '/tenants/:tenantId/status',
  requirePlatformRole(['SUPER_ADMIN']),
  updateTenantStatusHandler,
);
adminRouter.get(
  '/audit-logs',
  requirePlatformRole(['SUPER_ADMIN']),
  listAuditLogsHandler,
);
adminRouter.get(
  '/users',
  requirePlatformRole(['SUPER_ADMIN']),
  listPlatformUsersHandler,
);
adminRouter.patch(
  '/users/:userId/role',
  requirePlatformRole(['SUPER_ADMIN']),
  updatePlatformUserRoleHandler,
);
adminRouter.post(
  '/tenants/:tenantId/quota-override',
  requirePlatformRole(['SUPER_ADMIN']),
  overrideTenantQuotaHandler,
);
adminRouter.get(
  '/settings/ai',
  requirePlatformRole(['SUPER_ADMIN']),
  getAiSettingsHandler,
);
adminRouter.put(
  '/settings/ai',
  requirePlatformRole(['SUPER_ADMIN']),
  updateAiSettingsHandler,
);
adminRouter.get(
  '/costs/summary',
  requirePlatformRole(['SUPER_ADMIN']),
  getAdminCostSummaryHandler,
);
adminRouter.post(
  '/tts/test',
  requirePlatformRole(['SUPER_ADMIN']),
  testTtsVoiceHandler,
);
adminRouter.get(
  '/tts/zeotool/voices',
  requirePlatformRole(['SUPER_ADMIN']),
  listZeoToolVoicesHandler,
);
adminRouter.get(
  '/storage/summary',
  requirePlatformRole(['SUPER_ADMIN']),
  getStorageSummaryHandler,
);
adminRouter.post(
  '/storage/clean-now',
  requirePlatformRole(['SUPER_ADMIN']),
  runStorageCleanNowHandler,
);
adminRouter.post(
  '/tenants/:tenantId/ai-credits/grant',
  requirePlatformRole(['SUPER_ADMIN']),
  adminGrantAiCreditsHandler,
);
adminRouter.get(
  '/coupons',
  requirePlatformRole(['SUPER_ADMIN']),
  listCouponsAdminHandler,
);
adminRouter.post(
  '/coupons',
  requirePlatformRole(['SUPER_ADMIN']),
  createCouponAdminHandler,
);
adminRouter.patch(
  '/coupons/:couponId',
  requirePlatformRole(['SUPER_ADMIN']),
  updateCouponAdminHandler,
);
adminRouter.get(
  '/affiliates',
  requirePlatformRole(['SUPER_ADMIN']),
  listAffiliatesAdminHandler,
);
adminRouter.patch(
  '/affiliates/:affiliateId',
  requirePlatformRole(['SUPER_ADMIN']),
  updateAffiliateAdminHandler,
);
adminRouter.patch(
  '/commissions/:commissionId',
  requirePlatformRole(['SUPER_ADMIN']),
  updateCommissionAdminHandler,
);
adminRouter.post(
  '/withdrawals/:withdrawalId/process',
  requirePlatformRole(['SUPER_ADMIN']),
  processWithdrawalAdminHandler,
);
adminRouter.get(
  '/telegram/webhook',
  requirePlatformRole(['SUPER_ADMIN']),
  getTelegramWebhookAdminHandler,
);
adminRouter.post(
  '/telegram/webhook',
  requirePlatformRole(['SUPER_ADMIN']),
  setTelegramWebhookAdminHandler,
);
