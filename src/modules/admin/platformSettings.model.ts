import mongoose, { Document, Model, Schema } from 'mongoose';

export interface IImageModelConfig {
  id: string;
  label: string;
  steps?: number;
  cfgScale?: number;
  estimatedCostPerImageUsd?: number;
  enabled: boolean;
}

export interface ITextModelConfig {
  id: string;
  label: string;
  enabled: boolean;
}

export type TtsProviderSetting = 'edge-tts' | 'fish-audio' | 'elevenlabs' | 'zeotool';

export interface IPlatformSettings extends Document {
  key: string;
  imageModels: IImageModelConfig[];
  textModels: ITextModelConfig[];
  bengaliOverlayFont: string;
  englishOverlayFont: string;
  ttsProvider: TtsProviderSetting;
  ttsEdgeVoice: string;
  ttsFishAudioVoiceId: string;
  ttsFishAudioModel: string;
  ttsElevenLabsVoiceId: string;
  ttsElevenLabsModelId: string;
  ttsZeoToolVoiceId: string;
  ttsZeoToolModelId: string;
  publishedVideoRetentionHours: number;
  publishedMediaRetentionDays: number;
  failedMediaRetentionDays: number;
  globalTextBrain: string;
  globalImageBrain: string;
  updatedByUserId: string;
  createdAt: Date;
  updatedAt: Date;
}

const imageModelSchema = new Schema<IImageModelConfig>(
  {
    id: { type: String, required: true, trim: true },
    label: { type: String, default: '', trim: true },
    steps: { type: Number, required: false },
    cfgScale: { type: Number, required: false },
    estimatedCostPerImageUsd: { type: Number, required: false },
    enabled: { type: Boolean, default: true },
  },
  { _id: false },
);

const textModelSchema = new Schema<ITextModelConfig>(
  {
    id: { type: String, required: true, trim: true },
    label: { type: String, default: '', trim: true },
    enabled: { type: Boolean, default: true },
  },
  { _id: false },
);

const platformSettingsSchema = new Schema<IPlatformSettings>(
  {
    key: { type: String, required: true, unique: true, default: 'ai_models' },
    imageModels: { type: [imageModelSchema], default: [] },
    textModels: { type: [textModelSchema], default: [] },
    bengaliOverlayFont: { type: String, default: '', trim: true },
    englishOverlayFont: { type: String, default: '', trim: true },
    ttsProvider: {
      type: String,
      enum: ['edge-tts', 'fish-audio', 'elevenlabs', 'zeotool'],
      default: 'edge-tts',
    },
    ttsEdgeVoice: { type: String, default: 'bn-BD-PradeepNeural', trim: true },
    ttsFishAudioVoiceId: { type: String, default: '', trim: true },
    ttsFishAudioModel: { type: String, default: 's2.1-pro', trim: true },
    ttsElevenLabsVoiceId: { type: String, default: '', trim: true },
    ttsElevenLabsModelId: { type: String, default: 'eleven_v3', trim: true },
    ttsZeoToolVoiceId: { type: String, default: '', trim: true },
    ttsZeoToolModelId: { type: String, default: 'eleven_v4', trim: true },
    publishedVideoRetentionHours: { type: Number, default: 24, min: 1, max: 8760 },
    publishedMediaRetentionDays: { type: Number, default: 7, min: 1, max: 365 },
    failedMediaRetentionDays: { type: Number, default: 7, min: 1, max: 365 },
    globalTextBrain: { type: String, default: '', trim: true },
    globalImageBrain: { type: String, default: '', trim: true },
    updatedByUserId: { type: String, default: '' },
  },
  {
    timestamps: true,
    collection: 'platform_settings',
  },
);

export const PlatformSettings: Model<IPlatformSettings> =
  (mongoose.models.PlatformSettings as Model<IPlatformSettings>) ||
  mongoose.model<IPlatformSettings>('PlatformSettings', platformSettingsSchema);
