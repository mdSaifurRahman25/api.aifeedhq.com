import { AuthContext } from '../../middleware/requireAuth.js';
import { TenantMembershipSummary } from '../tenants/tenants.service.js';
import { serializeTenantMembership } from '../tenants/tenants.view.js';

/**
 * Serializes the authenticated user profile, `platformRole`, and tenant memberships.
 */
export function serializeCurrentUser(
  auth: AuthContext,
  tenants: TenantMembershipSummary[],
  timezone = 'UTC',
  avatarUrl = '',
) {
  return {
    authType: auth.authType,
    user: {
      ...auth.user,
      timezone,
      avatarUrl,
    },
    tenants: tenants.map(serializeTenantMembership),
  };
}
