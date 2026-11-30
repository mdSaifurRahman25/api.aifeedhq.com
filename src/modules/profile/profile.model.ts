import mongoose, { Document, Model, Schema } from 'mongoose';

export interface ISocialLinks {
  facebook?: string;
  instagram?: string;
  linkedin?: string;
  pinterest?: string;
  x?: string;
  tiktok?: string;
  youtube?: string;
  website?: string;
}

export interface IUserProfile extends Document {
  userId: string;
  phone: string;
  bio: string;
  avatarUrl: string;
  timezone: string;
  socialLinks: ISocialLinks;
  createdAt: Date;
  updatedAt: Date;
}

const socialLinksSchema = new Schema<ISocialLinks>(
  {
    facebook: { type: String, default: '' },
    instagram: { type: String, default: '' },
    linkedin: { type: String, default: '' },
    pinterest: { type: String, default: '' },
    x: { type: String, default: '' },
    tiktok: { type: String, default: '' },
    youtube: { type: String, default: '' },
    website: { type: String, default: '' },
  },
  { _id: false },
);

const userProfileSchema = new Schema<IUserProfile>(
  {
    userId: { type: String, required: true, unique: true, index: true },
    phone: { type: String, default: '' },
    bio: { type: String, default: '' },
    avatarUrl: { type: String, default: '' },
    timezone: { type: String, default: 'Asia/Dhaka' },
    socialLinks: { type: socialLinksSchema, default: () => ({}) },
  },
  { timestamps: true },
);

export const UserProfile: Model<IUserProfile> =
  (mongoose.models.UserProfile as Model<IUserProfile>) ||
  mongoose.model<IUserProfile>('UserProfile', userProfileSchema);
