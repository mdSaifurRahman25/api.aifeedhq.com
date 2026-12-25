import mongoose, { Document, Model, Schema } from 'mongoose';
import { PostType } from './posts.model.js';

export type TopicHistorySource = 'ai_suggested' | 'post_log';

export interface IWorkspaceTopicHistory extends Document {
  tenantId: string;
  workspaceId: string;
  topic: string;
  normalizedTopic: string;
  postType: PostType;
  source: TopicHistorySource;
  createdAt: Date;
  updatedAt: Date;
}

const workspaceTopicHistorySchema = new Schema<IWorkspaceTopicHistory>(
  {
    tenantId: { type: String, required: true, index: true },
    workspaceId: { type: String, required: true, index: true },
    topic: { type: String, required: true },
    normalizedTopic: { type: String, required: true },
    postType: {
      type: String,
      required: true,
      enum: ['Text', 'Image', 'Carousel', 'Reel', 'Story', 'Long_Video'],
    },
    source: {
      type: String,
      required: true,
      enum: ['ai_suggested', 'post_log'],
      default: 'ai_suggested',
    },
  },
  { timestamps: true },
);

workspaceTopicHistorySchema.index({ tenantId: 1, workspaceId: 1, createdAt: -1 });
workspaceTopicHistorySchema.index({ tenantId: 1, workspaceId: 1, normalizedTopic: 1 });

export const WorkspaceTopicHistory: Model<IWorkspaceTopicHistory> =
  (mongoose.models.WorkspaceTopicHistory as Model<IWorkspaceTopicHistory>) ||
  mongoose.model<IWorkspaceTopicHistory>('WorkspaceTopicHistory', workspaceTopicHistorySchema);
