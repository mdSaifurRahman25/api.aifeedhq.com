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

export interface IPlatformSettings extends Document {
  key: string;
  imageModels: IImageModelConfig[];
  textModels: ITextModelConfig[];
  bengaliOverlayFont: string;
  englishOverlayFont: string;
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
    bengaliOverlayFont: { type: String, default: 'Hind Siliguri', trim: true },
    englishOverlayFont: { type: String, default: '', trim: true },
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
