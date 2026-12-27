import mongoose, { Document, Model, Schema } from 'mongoose';
import { SocialPlatform } from '../../channels/types.js';

export type PostType =
  | 'Text'
  | 'Image'
  | 'Carousel'
  | 'Reel'
  | 'Story'
  | 'Long_Video';
export type PostStatus =
  | 'Pending'
  | 'QUEUED'
  | 'Processing'
  | 'Scheduled'
  | 'Published'
  | 'Failed';

export type FollowUpCommentStatus = 'pending' | 'posted' | 'failed' | 'skipped';

export interface IFollowUpCommentItem {
  text: string;
  status: FollowUpCommentStatus;
  remoteCommentId?: string;
  error?: string;
  postedAt?: Date | null;
}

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
  mediaUrl: string;
  mediaUrls?: string[];
  studioPayload?: Record<string, unknown> | null;
  followUpCommentCount?: number;
  followUpComments?: IFollowUpCommentItem[];
  scheduledTime: Date;
  fbPostId: string;
  status: PostStatus;
  errorLogs: string;
  workerLockOwner: string;
  workerLockUntil: Date | null;
  attemptCount: number;
  usedTextModel: string;
  usedImageModel: string;
  usedTtsProvider?: string;
  usedTtsVoice?: string;
  generationCostUsd: number;
  costIsEstimated: boolean;
  publishedAt?: Date | null;
  mediaPurgedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const followUpCommentSchema = new Schema<IFollowUpCommentItem>(
  {
    text: { type: String, required: true },
    status: {
      type: String,
      enum: ['pending', 'posted', 'failed', 'skipped'],
      default: 'pending',
    },
    remoteCommentId: { type: String, default: '' },
    error: { type: String, default: '' },
    postedAt: { type: Date, default: null },
  },
  { _id: false },
);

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
    sheetRowIndex: { type: Number, default: 0 },
    postType: {
      type: String,
      required: true,
      enum: ['Text', 'Image', 'Carousel', 'Reel', 'Story', 'Long_Video'],
    },
    topic: { type: String, required: true },
    generatedContent: { type: String, default: '' },
    mediaPath: { type: String, default: '' },
    mediaUrl: { type: String, default: '' },
    mediaUrls: { type: [String], default: [] },
    studioPayload: { type: Schema.Types.Mixed, default: null },
    followUpCommentCount: { type: Number, default: 0 },
    followUpComments: { type: [followUpCommentSchema], default: [] },
    scheduledTime: { type: Date, required: true, index: true },
    fbPostId: { type: String, default: '' },
    status: {
      type: String,
      required: true,
      enum: ['Pending', 'QUEUED', 'Processing', 'Scheduled', 'Published', 'Failed'],
      default: 'Pending',
      index: true,
    },
    errorLogs: { type: String, default: '' },
    workerLockOwner: { type: String, default: '' },
    workerLockUntil: { type: Date, default: null },
    attemptCount: { type: Number, default: 0 },
    usedTextModel: { type: String, default: '' },
    usedImageModel: { type: String, default: '' },
    usedTtsProvider: { type: String, default: '' },
    usedTtsVoice: { type: String, default: '' },
    generationCostUsd: { type: Number, default: 0 },
    costIsEstimated: { type: Boolean, default: true },
    publishedAt: { type: Date, default: null, index: true },
    mediaPurgedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'post_logs',
  },
);

postLogSchema.index({ workspaceId: 1, channelId: 1, postId: 1 }, { unique: true });
postLogSchema.index({ tenantId: 1, scheduledTime: -1 });
postLogSchema.index({ status: 1, scheduledTime: 1 });

export const PostLog: Model<IPostLog> =
  (mongoose.models.PostLog as Model<IPostLog>) ||
  mongoose.model<IPostLog>('PostLog', postLogSchema);
