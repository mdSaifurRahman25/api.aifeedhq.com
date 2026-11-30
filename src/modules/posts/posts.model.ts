import mongoose, { Document, Model, Schema } from 'mongoose';
import { SocialPlatform } from '../../channels/types.js';

export type PostType =
  | 'Text'
  | 'Image'
  | 'Carousel'
  | 'Reel'
  | 'Story'
  | 'Long_Video';
export type PostStatus = 'Pending' | 'Processing' | 'Scheduled' | 'Published' | 'Failed';

export interface IPostLog extends Document {
  tenantId: string;
  userId: string;
  workspaceId: string;
  channelId: string;
  platform: SocialPlatform;
  fbPageId: string;
  postId: string;
  sheetRowIndex: number;
  postType: PostType;
  topic: string;
  generatedContent: string;
  mediaPath: string;
  scheduledTime: Date;
  fbPostId: string;
  status: PostStatus;
  errorLogs: string;
  createdAt: Date;
  updatedAt: Date;
}

const postLogSchema = new Schema<IPostLog>(
  {
    tenantId: { type: String, default: '', index: true },
    userId: { type: String, required: true, index: true },
    workspaceId: { type: String, required: true, index: true },
    channelId: { type: String, default: '', index: true },
    platform: {
      type: String,
      default: 'facebook',
      enum: ['facebook', 'instagram', 'linkedin', 'pinterest', 'x', 'tiktok'],
    },
    fbPageId: { type: String, default: '' },
    postId: { type: String, required: true, index: true },
    sheetRowIndex: { type: Number, required: true },
    postType: {
      type: String,
      required: true,
      enum: ['Text', 'Image', 'Carousel', 'Reel', 'Story', 'Long_Video'],
    },
    topic: { type: String, required: true },
    generatedContent: { type: String, default: '' },
    mediaPath: { type: String, default: '' },
    scheduledTime: { type: Date, required: true, index: true },
    fbPostId: { type: String, default: '' },
    status: {
      type: String,
      required: true,
      enum: ['Pending', 'Processing', 'Scheduled', 'Published', 'Failed'],
      default: 'Pending',
      index: true,
    },
    errorLogs: { type: String, default: '' },
  },
  {
    timestamps: true,
    collection: 'post_logs',
  },
);

postLogSchema.index({ workspaceId: 1, channelId: 1, postId: 1 }, { unique: true });
postLogSchema.index({ tenantId: 1, scheduledTime: -1 });

export const PostLog: Model<IPostLog> =
  (mongoose.models.PostLog as Model<IPostLog>) ||
  mongoose.model<IPostLog>('PostLog', postLogSchema);
