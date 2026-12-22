import mongoose, { Document, Model, Schema } from 'mongoose';

export type BrandAssetType = 'logo' | 'image' | 'broll_video';

export interface IBrandAsset extends Document {
  tenantId: string;
  workspaceId: string;
  type: BrandAssetType;
  name: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  mediaUrl: string;
  mediaPath: string;
  storageKey: string;
  createdAt: Date;
  updatedAt: Date;
}

const brandAssetSchema = new Schema<IBrandAsset>(
  {
    tenantId: { type: String, required: true, index: true },
    workspaceId: { type: String, default: '', index: true },
    type: { type: String, required: true, enum: ['logo', 'image', 'broll_video'] },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true, min: 1 },
    durationSec: { type: Number, default: 0, min: 0 },
    mediaUrl: { type: String, required: true },
    mediaPath: { type: String, default: '' },
    storageKey: { type: String, default: '' },
  },
  { timestamps: true, collection: 'brand_assets' },
);

brandAssetSchema.index({ tenantId: 1, createdAt: -1 });

export const BrandAsset: Model<IBrandAsset> =
  (mongoose.models.BrandAsset as Model<IBrandAsset>) ||
  mongoose.model<IBrandAsset>('BrandAsset', brandAssetSchema);
