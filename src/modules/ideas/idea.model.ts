import mongoose, { Document, Model, Schema } from 'mongoose';
import { PostType } from '../posts/posts.model.js';

export type IdeaFormat = 'Text' | 'Image' | 'Carousel' | 'Reel' | 'Long_Video';
export type IdeaResearchTier = 'none' | 'rss' | 'gemini_deep';

export interface IIdeaResearchSource {
  title: string;
  url: string;
  source: string;
  publishedAt?: string;
  snippet?: string;
  tier: 'rss' | 'gemini_deep';
}

export interface IIdeaSuggestedAngle {
  title: string;
  format: IdeaFormat;
  hook: string;
}

export interface IIdeaChatMessage {
  role: 'user' | 'assistant';
  inputType: 'voice' | 'text';
  content: string;
  critiquePoints: string[];
  suggestedAngles: IIdeaSuggestedAngle[];
  researchTier: IdeaResearchTier;
  researchSources: IIdeaResearchSource[];
  deepSearchSuggested: boolean;
  deepSearchReason: string;
  deepSearchQuery: string;
  createdAt: Date;
}

export interface IIdeaSummaryDraft {
  title: string;
  topic: string;
  hook: string;
  keyPoints: string[];
  targetAngle: string;
  recommendedFormat: IdeaFormat;
  notes: string;
  researchSources: IIdeaResearchSource[];
}

export interface IIdeaChatSession extends Document {
  tenantId: string;
  userId: string;
  workspaceId: string;
  title: string;
  language: 'bn' | 'en' | 'mixed';
  messages: IIdeaChatMessage[];
  latestSummaryDraft: IIdeaSummaryDraft | null;
  briefId: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const researchSourceSchema = new Schema<IIdeaResearchSource>(
  {
    title: { type: String, required: true, trim: true },
    url: { type: String, default: '', trim: true },
    source: { type: String, default: '', trim: true },
    publishedAt: { type: String, default: '' },
    snippet: { type: String, default: '' },
    tier: { type: String, enum: ['rss', 'gemini_deep'], default: 'rss' },
  },
  { _id: false },
);

const suggestedAngleSchema = new Schema<IIdeaSuggestedAngle>(
  {
    title: { type: String, required: true, trim: true },
    format: {
      type: String,
      enum: ['Text', 'Image', 'Carousel', 'Reel', 'Long_Video'],
      default: 'Reel',
    },
    hook: { type: String, default: '', trim: true },
  },
  { _id: false },
);

const chatMessageSchema = new Schema<IIdeaChatMessage>(
  {
    role: { type: String, enum: ['user', 'assistant'], required: true },
    inputType: { type: String, enum: ['voice', 'text'], default: 'text' },
    content: { type: String, required: true },
    critiquePoints: { type: [String], default: [] },
    suggestedAngles: { type: [suggestedAngleSchema], default: [] },
    researchTier: {
      type: String,
      enum: ['none', 'rss', 'gemini_deep'],
      default: 'none',
    },
    researchSources: { type: [researchSourceSchema], default: [] },
    deepSearchSuggested: { type: Boolean, default: false },
    deepSearchReason: { type: String, default: '' },
    deepSearchQuery: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const summaryDraftSchema = new Schema<IIdeaSummaryDraft>(
  {
    title: { type: String, default: '' },
    topic: { type: String, default: '' },
    hook: { type: String, default: '' },
    keyPoints: { type: [String], default: [] },
    targetAngle: { type: String, default: '' },
    recommendedFormat: {
      type: String,
      enum: ['Text', 'Image', 'Carousel', 'Reel', 'Long_Video'],
      default: 'Reel',
    },
    notes: { type: String, default: '' },
    researchSources: { type: [researchSourceSchema], default: [] },
  },
  { _id: false },
);

export const IDEA_CHAT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const ideaChatSessionSchema = new Schema<IIdeaChatSession>(
  {
    tenantId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    workspaceId: { type: String, required: true, index: true },
    title: { type: String, default: 'Untitled Voice Idea', trim: true },
    language: { type: String, enum: ['bn', 'en', 'mixed'], default: 'mixed' },
    messages: { type: [chatMessageSchema], default: [] },
    latestSummaryDraft: { type: summaryDraftSchema, default: null },
    briefId: { type: String, default: '' },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + IDEA_CHAT_TTL_MS),
      index: { expireAfterSeconds: 0 },
    },
  },
  {
    timestamps: true,
    collection: 'idea_chat_sessions',
  },
);

ideaChatSessionSchema.index({ tenantId: 1, workspaceId: 1, updatedAt: -1 });

export const IdeaChatSession: Model<IIdeaChatSession> =
  (mongoose.models.IdeaChatSession as Model<IIdeaChatSession>) ||
  mongoose.model<IIdeaChatSession>('IdeaChatSession', ideaChatSessionSchema);

export type IdeaBriefStatus = 'saved' | 'in_studio' | 'queued' | 'published';

export interface IIdeaBrief extends Document {
  tenantId: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  title: string;
  topic: string;
  hook: string;
  keyPoints: string[];
  targetAngle: string;
  recommendedFormat: IdeaFormat;
  userNotes: string;
  researchSources: IIdeaResearchSource[];
  status: IdeaBriefStatus;
  linkedPostLogIds: string[];
  lastLaunchedPostType?: PostType;
  createdAt: Date;
  updatedAt: Date;
}

const ideaBriefSchema = new Schema<IIdeaBrief>(
  {
    tenantId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    workspaceId: { type: String, required: true, index: true },
    sessionId: { type: String, default: '' },
    title: { type: String, required: true, trim: true },
    topic: { type: String, required: true, trim: true },
    hook: { type: String, default: '', trim: true },
    keyPoints: { type: [String], default: [] },
    targetAngle: { type: String, default: '', trim: true },
    recommendedFormat: {
      type: String,
      enum: ['Text', 'Image', 'Carousel', 'Reel', 'Long_Video'],
      default: 'Reel',
    },
    userNotes: { type: String, default: '' },
    researchSources: { type: [researchSourceSchema], default: [] },
    status: {
      type: String,
      enum: ['saved', 'in_studio', 'queued', 'published'],
      default: 'saved',
      index: true,
    },
    linkedPostLogIds: { type: [String], default: [] },
    lastLaunchedPostType: {
      type: String,
      enum: ['Text', 'Image', 'Carousel', 'Reel', 'Story', 'Long_Video'],
    },
  },
  {
    timestamps: true,
    collection: 'idea_briefs',
  },
);

ideaBriefSchema.index({ tenantId: 1, workspaceId: 1, updatedAt: -1 });
ideaBriefSchema.index({ tenantId: 1, status: 1, updatedAt: -1 });

export const IdeaBrief: Model<IIdeaBrief> =
  (mongoose.models.IdeaBrief as Model<IIdeaBrief>) ||
  mongoose.model<IIdeaBrief>('IdeaBrief', ideaBriefSchema);
