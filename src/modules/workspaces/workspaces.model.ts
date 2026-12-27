import mongoose, { Document, Model, Schema } from 'mongoose';

export type WorkspaceVoiceStatus = 'none' | 'training' | 'ready' | 'failed';
export type WorkspaceVoiceMode = 'platform_default' | 'catalog_preset' | 'cloned_brand';
export type AiBrainSource = 'google_doc' | 'in_app';
export type WorkspaceContentLanguage = 'bn' | 'en' | 'both';
export type WorkspaceReelVisualStyle = '2d_animation' | '3d_presenter' | 'mixed';

export interface IWorkspaceConfig extends Document {
  tenantId: string;
  userId: string;
  name: string;
  timezone: string;
  contentLanguage: WorkspaceContentLanguage;
  reelVisualStyle: WorkspaceReelVisualStyle;
  googleSheetId: string;
  googleDocBrainId: string;
  aiBrainSource: AiBrainSource;
  aiBrainText: string;
  fbPageId: string;
  fbPageAccessToken: string;
  webhookVerifyToken: string;
  autoPostEnabled: boolean;
  autoCommentReplyEnabled: boolean;
  autoInboxReplyEnabled: boolean;
  voiceName: string;
  voiceStatus: WorkspaceVoiceStatus;
  voiceError: string;
  voiceSampleUrl: string;
  voiceSampleData?: Buffer;
  voiceSampleContentType?: string;
  voiceMode: WorkspaceVoiceMode;
  selectedPlatformVoiceId: string;
  selectedPlatformVoiceName: string;
  voiceFishAudioId: string;
  voiceElevenLabsId: string;
  voiceZeoToolId: string;
  createdAt: Date;
  updatedAt: Date;
}

const workspaceConfigSchema = new Schema<IWorkspaceConfig>(
  {
    tenantId: { type: String, default: '', index: true },
    userId: { type: String, required: true, index: true },
    name: { type: String, default: 'Primary Page' },
    timezone: { type: String, default: '' },
    contentLanguage: {
      type: String,
      enum: ['bn', 'en', 'both'],
      default: 'both',
    },
    reelVisualStyle: {
      type: String,
      enum: ['2d_animation', '3d_presenter', 'mixed'],
      default: '2d_animation',
    },
    googleSheetId: { type: String, default: '' },
    googleDocBrainId: { type: String, default: '' },
    aiBrainSource: {
      type: String,
      enum: ['google_doc', 'in_app'],
      default: 'in_app',
    },
    aiBrainText: { type: String, default: '' },
    fbPageId: { type: String, default: '', index: true },
    fbPageAccessToken: { type: String, default: '' },
    webhookVerifyToken: { type: String, default: '' },
    autoPostEnabled: { type: Boolean, default: false },
    autoCommentReplyEnabled: { type: Boolean, default: false },
    autoInboxReplyEnabled: { type: Boolean, default: false },
    voiceName: { type: String, default: '', trim: true },
    voiceStatus: {
      type: String,
      enum: ['none', 'training', 'ready', 'failed'],
      default: 'none',
    },
    voiceError: { type: String, default: '', trim: true },
    voiceSampleUrl: { type: String, default: '', trim: true },
    voiceSampleData: { type: Buffer, select: false },
    voiceSampleContentType: { type: String, default: '', trim: true },
    voiceMode: {
      type: String,
      enum: ['platform_default', 'catalog_preset', 'cloned_brand'],
      default: 'platform_default',
    },
    selectedPlatformVoiceId: { type: String, default: '', trim: true },
    selectedPlatformVoiceName: { type: String, default: '', trim: true },
    voiceFishAudioId: { type: String, default: '', trim: true },
    voiceElevenLabsId: { type: String, default: '', trim: true },
    voiceZeoToolId: { type: String, default: '', trim: true },
  },
  {
    timestamps: true,
    collection: 'workspace_configs',
  },
);

workspaceConfigSchema.index({ tenantId: 1, createdAt: 1 });
workspaceConfigSchema.index({ userId: 1, createdAt: 1 });

export function extractWorkspaceVoiceSampleBinary(
  workspace:
    | Pick<IWorkspaceConfig, 'voiceSampleData' | 'voiceSampleContentType'>
    | undefined
    | null,
): { buffer: Buffer; contentType: string } | null {
  if (!workspace?.voiceSampleData) return null;
  const rawData: unknown = workspace.voiceSampleData;
  const buffer = Buffer.isBuffer(rawData)
    ? rawData
    : rawData instanceof Uint8Array
      ? Buffer.from(rawData)
      : (rawData as { buffer?: Buffer | Uint8Array }).buffer
        ? Buffer.from((rawData as { buffer: Uint8Array }).buffer)
        : Buffer.alloc(0);
  if (buffer.byteLength === 0) return null;
  return {
    buffer,
    contentType: workspace.voiceSampleContentType?.trim() || 'audio/mpeg',
  };
}

export const WorkspaceConfig: Model<IWorkspaceConfig> =
  (mongoose.models.WorkspaceConfig as Model<IWorkspaceConfig>) ||
  mongoose.model<IWorkspaceConfig>('WorkspaceConfig', workspaceConfigSchema);
