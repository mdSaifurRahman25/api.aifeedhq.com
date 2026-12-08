import { decryptSecret, maskSecret } from '../../core/crypto.js';
import { IWorkspaceConfig } from './workspaces.model.js';

/**
 * Serializes a workspace document while strictly masking `fbPageAccessToken`.
 */
export function serializeWorkspace(doc: IWorkspaceConfig | null) {
  const defaultSheetId = process.env.DEFAULT_GOOGLE_SHEET_ID || '';
  const defaultDocBrainId = process.env.DEFAULT_GOOGLE_DOC_BRAIN_ID || '';

  if (!doc) {
    return {
      id: '',
      name: 'Primary Page',
      timezone: '',
      googleSheetId: defaultSheetId,
      googleDocBrainId: defaultDocBrainId,
      aiBrainSource: 'in_app' as const,
      aiBrainText: '',
      fbPageId: '',
      hasFbPageAccessToken: false,
      fbPageAccessTokenPreview: '',
      webhookVerifyToken: '',
      autoPostEnabled: false,
      autoCommentReplyEnabled: false,
      autoInboxReplyEnabled: false,
      hasCustomVoice: false,
      voiceName: '',
      voiceStatus: 'none' as const,
      voiceError: '',
      voiceSampleUrl: '',
    };
  }

  let decryptedToken = '';
  try {
    decryptedToken = decryptSecret(doc.fbPageAccessToken);
  } catch {
    decryptedToken = '';
  }

  return {
    id: doc._id.toString(),
    name: doc.name || 'Primary Page',
    timezone: doc.timezone || '',
    googleSheetId: doc.googleSheetId || defaultSheetId,
    googleDocBrainId: doc.googleDocBrainId || defaultDocBrainId,
    aiBrainSource:
      doc.aiBrainText?.trim() || doc.aiBrainSource === 'in_app' || !doc.googleDocBrainId?.trim()
        ? ('in_app' as const)
        : ('google_doc' as const),
    aiBrainText: doc.aiBrainText || '',
    fbPageId: doc.fbPageId,
    hasFbPageAccessToken: Boolean(decryptedToken),
    fbPageAccessTokenPreview: maskSecret(decryptedToken),
    webhookVerifyToken: doc.webhookVerifyToken,
    autoPostEnabled: doc.autoPostEnabled,
    autoCommentReplyEnabled: doc.autoCommentReplyEnabled,
    autoInboxReplyEnabled: doc.autoInboxReplyEnabled,
    hasCustomVoice: Boolean(
      doc.voiceFishAudioId ||
        doc.voiceElevenLabsId ||
        doc.voiceZeoToolId ||
        doc.voiceSampleUrl,
    ),
    voiceName: doc.voiceName || '',
    voiceStatus: doc.voiceStatus || 'none',
    voiceError: doc.voiceError || '',
    voiceSampleUrl: doc.voiceSampleUrl || '',
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/**
 * Serializes a list of workspaces for list responses.
 */
export function serializeWorkspaces(docs: IWorkspaceConfig[]) {
  return {
    workspaces: docs.map((doc) => serializeWorkspace(doc)),
  };
}
