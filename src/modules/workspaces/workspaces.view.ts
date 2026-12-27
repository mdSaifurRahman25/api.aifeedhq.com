import { decryptSecret, maskSecret } from '../../core/crypto.js';
import { IWorkspaceConfig, WorkspaceVoiceMode } from './workspaces.model.js';

function resolveSerializedVoiceMode(doc: IWorkspaceConfig, hasCustomVoice: boolean): WorkspaceVoiceMode {
  if (
    doc.voiceMode === 'platform_default' ||
    doc.voiceMode === 'catalog_preset' ||
    doc.voiceMode === 'cloned_brand'
  ) {
    if (doc.voiceMode === 'cloned_brand' && !hasCustomVoice) {
      return 'platform_default';
    }
    return doc.voiceMode;
  }
  return hasCustomVoice ? 'cloned_brand' : 'platform_default';
}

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
      contentLanguage: 'both' as const,
      reelVisualStyle: '2d_animation' as const,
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
      voiceMode: 'platform_default' as const,
      selectedPlatformVoiceId: '',
      selectedPlatformVoiceName: '',
    };
  }

  let decryptedToken = '';
  try {
    decryptedToken = decryptSecret(doc.fbPageAccessToken);
  } catch {
    decryptedToken = '';
  }

  const hasCustomVoice = Boolean(
    doc.voiceFishAudioId ||
      doc.voiceElevenLabsId ||
      doc.voiceZeoToolId,
  );
  const voiceMode = resolveSerializedVoiceMode(doc, hasCustomVoice);

  return {
    id: doc._id.toString(),
    name: doc.name || 'Primary Page',
    timezone: doc.timezone || '',
    contentLanguage:
      doc.contentLanguage === 'bn' || doc.contentLanguage === 'en' || doc.contentLanguage === 'both'
        ? doc.contentLanguage
        : ('both' as const),
    reelVisualStyle:
      doc.reelVisualStyle === '3d_presenter'
        ? ('3d_presenter' as const)
        : doc.reelVisualStyle === 'mixed'
          ? ('mixed' as const)
          : ('2d_animation' as const),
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
    hasCustomVoice,
    voiceName: doc.voiceName || '',
    voiceStatus: doc.voiceStatus || 'none',
    voiceError: doc.voiceError || '',
    voiceSampleUrl: doc.voiceSampleUrl || '',
    voiceMode,
    selectedPlatformVoiceId: doc.selectedPlatformVoiceId || '',
    selectedPlatformVoiceName: doc.selectedPlatformVoiceName || '',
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
