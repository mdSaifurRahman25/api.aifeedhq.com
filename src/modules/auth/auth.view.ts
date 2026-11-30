import { AuthContext } from '../../middleware/requireAuth.js';

/**
 * Serializes the authenticated user payload for `GET /api/me`.
 */
export function serializeCurrentUser(auth: AuthContext) {
  return {
    authType: auth.authType,
    user: auth.user,
  };
}
