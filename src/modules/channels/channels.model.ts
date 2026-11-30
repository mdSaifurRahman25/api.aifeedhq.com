import mongoose, { Document, Model, Schema } from 'mongoose';
import { SocialPlatform } from '../../channels/types.js';

export type SocialChannelStatus = 'connected' | 'token_expired' | 'disconnected';

export interface ISocialChannel extends Document {
  tenantId: string;
  workspaceId: string;
  platform: SocialPlatform;
  externalAccountId: string;
  displayName: string;
  encryptedAccessToken: string;
  encryptedRefreshToken: string;
  tokenExpiresAt: Date | null;
  scopes: string[];
  webhookVerifyToken: string;
  autoPostEnabled: boolean;
  autoCommentReplyEnabled: boolean;
  autoInboxReplyEnabled: boolean;
  status: SocialChannelStatus;
  createdAt: Date;
  updatedAt: Date;
}

const socialChannelSchema = new Schema<ISocialChannel>(
  {
    tenantId: { type: String, required: true, index: true },
    workspaceId: { type: String, required: true, index: true },
    platform: {
      type: String,
      required: true,
      enum: ['facebook', 'instagram', 'linkedin', 'pinterest', 'x', 'tiktok'],
      index: true,
    },
    externalAccountId: { type: String, required: true, trim: true },
    displayName: { type: String, default: '', trim: true },
    encryptedAccessToken: { type: String, default: '' },
    encryptedRefreshToken: { type: String, default: '' },
    tokenExpiresAt: { type: Date, default: null },
    scopes: { type: [String], default: [] },
    webhookVerifyToken: { type: String, default: '' },
    autoPostEnabled: { type: Boolean, default: false },
    autoCommentReplyEnabled: { type: Boolean, default: false },
    autoInboxReplyEnabled: { type: Boolean, default: false },
    status: {
      type: String,
      required: true,
      enum: ['connected', 'token_expired', 'disconnected'],
      default: 'connected',
      index: true,
    },
  },
  {
    timestamps: true,
    collection: 'social_channels',
  },
);

socialChannelSchema.index(
  { tenantId: 1, platform: 1, externalAccountId: 1 },
  { unique: true },
);
socialChannelSchema.index({ platform: 1, externalAccountId: 1 });

export const SocialChannel: Model<ISocialChannel> =
  (mongoose.models.SocialChannel as Model<ISocialChannel>) ||
  mongoose.model<ISocialChannel>('SocialChannel', socialChannelSchema);
