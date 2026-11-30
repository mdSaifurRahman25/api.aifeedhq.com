import mongoose, { Document, Model, Schema } from 'mongoose';
import { SocialPlatform } from '../../channels/types.js';

export type InteractionType = 'comment' | 'message';

export interface IInteractionLog extends Document {
  tenantId: string;
  userId: string;
  workspaceId: string;
  channelId: string;
  platform: SocialPlatform;
  externalEventId: string;
  fbPageId: string;
  type: InteractionType;
  senderId: string;
  senderName: string;
  postId: string;
  userText: string;
  aiReplyText: string;
  fbReplyId: string;
  timestamp: Date;
}

const interactionLogSchema = new Schema<IInteractionLog>(
  {
    tenantId: { type: String, default: '', index: true },
    userId: { type: String, required: true, index: true },
    workspaceId: { type: String, default: '', index: true },
    channelId: { type: String, default: '', index: true },
    platform: {
      type: String,
      default: 'facebook',
      enum: ['facebook', 'instagram', 'linkedin', 'pinterest', 'x', 'tiktok'],
    },
    externalEventId: { type: String, default: '' },
    fbPageId: { type: String, default: '' },
    type: {
      type: String,
      required: true,
      enum: ['comment', 'message'],
      index: true,
    },
    senderId: { type: String, required: true, index: true },
    senderName: { type: String, default: '' },
    postId: { type: String, default: '' },
    userText: { type: String, required: true },
    aiReplyText: { type: String, required: true },
    fbReplyId: { type: String, default: '' },
    timestamp: { type: Date, default: Date.now, index: true },
  },
  {
    collection: 'interaction_logs',
  },
);

interactionLogSchema.index({ tenantId: 1, timestamp: -1 });
interactionLogSchema.index(
  { platform: 1, externalEventId: 1 },
  {
    unique: true,
    partialFilterExpression: { externalEventId: { $gt: '' } },
  },
);

export const InteractionLog: Model<IInteractionLog> =
  (mongoose.models.InteractionLog as Model<IInteractionLog>) ||
  mongoose.model<IInteractionLog>('InteractionLog', interactionLogSchema);
