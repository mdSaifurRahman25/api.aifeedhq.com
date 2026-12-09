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

export interface ITalkingCharacter {
  closedUrl?: string;
  closedPath?: string;
  halfUrl?: string;
  halfPath?: string;
  openUrl?: string;
  openPath?: string;
}

export interface IUserProfile extends Document {
  userId: string;
  phone: string;
  bio: string;
  avatarUrl: string;
  timezone: string;
  socialLinks: ISocialLinks;
  talkingCharacter: ITalkingCharacter;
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

const talkingCharacterSchema = new Schema<ITalkingCharacter>(
  {
    closedUrl: { type: String, default: '' },
    closedPath: { type: String, default: '' },
    halfUrl: { type: String, default: '' },
    halfPath: { type: String, default: '' },
    openUrl: { type: String, default: '' },
    openPath: { type: String, default: '' },
  },
  { _id: false },
);

const userProfileSchema = new Schema<IUserProfile>(
  {
    userId: { type: String, required: true, unique: true, index: true },
    phone: { type: String, default: '' },
    bio: { type: String, default: '' },
    avatarUrl: { type: String, default: '' },
    timezone: { type: String, default: '' },
    socialLinks: { type: socialLinksSchema, default: () => ({}) },
    talkingCharacter: { type: talkingCharacterSchema, default: () => ({}) },
  },
  { timestamps: true },
);

export const UserProfile: Model<IUserProfile> =
  (mongoose.models.UserProfile as Model<IUserProfile>) ||
  mongoose.model<IUserProfile>('UserProfile', userProfileSchema);
