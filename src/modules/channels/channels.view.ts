import { getSocialChannelAdapter } from '../../channels/registry.js';
import { decryptSecret, maskSecret } from '../../core/crypto.js';
import { ISocialChannel } from './channels.model.js';

/**
 * Serializes a `SocialChannel` document while strictly masking access/refresh tokens.
 */
export function serializeChannel(doc: ISocialChannel) {
  let decryptedToken = '';
  try {
    decryptedToken = decryptSecret(doc.encryptedAccessToken);
  } catch {
    decryptedToken = '';
  }

  let supportedPostTypes: string[] = [];
  try {
    supportedPostTypes = Array.from(
      getSocialChannelAdapter(doc.platform).supportedPostTypes,
    );
  } catch {
    supportedPostTypes = [];
  }

  return {
    id: doc._id.toString(),
    tenantId: doc.tenantId,
    workspaceId: doc.workspaceId,
    platform: doc.platform,
    externalAccountId: doc.externalAccountId,
    displayName: doc.displayName || doc.externalAccountId,
    hasAccessToken: Boolean(decryptedToken),
    accessTokenPreview: maskSecret(decryptedToken),
    tokenExpiresAt: doc.tokenExpiresAt,
    scopes: doc.scopes,
    webhookVerifyToken: doc.webhookVerifyToken,
    autoPostEnabled: doc.autoPostEnabled,
    autoCommentReplyEnabled: doc.autoCommentReplyEnabled,
    autoInboxReplyEnabled: doc.autoInboxReplyEnabled,
    status: doc.status,
    supportedPostTypes,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function serializeChannelList(docs: ISocialChannel[]) {
  return {
    channels: docs.map(serializeChannel),
  };
}
