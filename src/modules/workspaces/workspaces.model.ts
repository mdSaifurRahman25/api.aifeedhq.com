import mongoose, { Document, Model, Schema } from 'mongoose';

export interface IWorkspaceConfig extends Document {
  tenantId: string;
  userId: string;
  name: string;
  timezone: string;
  googleSheetId: string;
  googleDocBrainId: string;
  fbPageId: string;
  fbPageAccessToken: string;
  webhookVerifyToken: string;
  autoPostEnabled: boolean;
  autoCommentReplyEnabled: boolean;
  autoInboxReplyEnabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const workspaceConfigSchema = new Schema<IWorkspaceConfig>(
  {
    tenantId: { type: String, default: '', index: true },
    userId: { type: String, required: true, index: true },
    name: { type: String, default: 'Primary Page' },
    timezone: { type: String, default: '' },
    googleSheetId: { type: String, default: '' },
    googleDocBrainId: { type: String, default: '' },
    fbPageId: { type: String, default: '', index: true },
    fbPageAccessToken: { type: String, default: '' },
    webhookVerifyToken: { type: String, default: '' },
    autoPostEnabled: { type: Boolean, default: false },
    autoCommentReplyEnabled: { type: Boolean, default: false },
    autoInboxReplyEnabled: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    collection: 'workspace_configs',
  },
);

workspaceConfigSchema.index({ tenantId: 1, createdAt: 1 });
workspaceConfigSchema.index({ userId: 1, createdAt: 1 });

export const WorkspaceConfig: Model<IWorkspaceConfig> =
  (mongoose.models.WorkspaceConfig as Model<IWorkspaceConfig>) ||
  mongoose.model<IWorkspaceConfig>('WorkspaceConfig', workspaceConfigSchema);
