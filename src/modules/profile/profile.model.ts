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
  closedData?: Buffer;
  closedContentType?: string;
  halfUrl?: string;
  halfPath?: string;
  halfData?: Buffer;
  halfContentType?: string;
  openUrl?: string;
  openPath?: string;
  openData?: Buffer;
  openContentType?: string;
}

export type LongVideoImagesPerMinute = 6 | 8 | 10;
export type LongVideoSubtitleStyle = 'pill' | 'yellow' | 'outline' | 'ocean' | 'gold' | 'none';
export type LongVideoResolution = '720p' | '1080p';

export interface IUserProfile extends Document {
  userId: string;
  phone: string;
  bio: string;
  avatarUrl: string;
  avatarData?: Buffer;
  avatarContentType?: string;
  timezone: string;
  longVideoImagesPerMinute: LongVideoImagesPerMinute;
  longVideoSubtitleStyle: LongVideoSubtitleStyle;
  longVideoResolution: LongVideoResolution;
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
    closedData: { type: Buffer },
    closedContentType: { type: String, default: '' },
    halfUrl: { type: String, default: '' },
    halfPath: { type: String, default: '' },
    halfData: { type: Buffer },
    halfContentType: { type: String, default: '' },
    openUrl: { type: String, default: '' },
    openPath: { type: String, default: '' },
    openData: { type: Buffer },
    openContentType: { type: String, default: '' },
  },
  { _id: false },
);

export type TalkingCharacterPose = 'closed' | 'half' | 'open';

export function extractTalkingCharacterPoseBinary(
  tc: ITalkingCharacter | undefined | null,
  pose: TalkingCharacterPose,
): { buffer: Buffer; contentType: string } | null {
  if (!tc) return null;
  const rawData: unknown =
    pose === 'closed' ? tc.closedData : pose === 'half' ? tc.halfData : tc.openData;
  if (!rawData) return null;
  const buffer = Buffer.isBuffer(rawData)
    ? rawData
    : rawData instanceof Uint8Array
      ? Buffer.from(rawData)
      : (rawData as unknown as { buffer?: Buffer | Uint8Array }).buffer
        ? Buffer.from((rawData as unknown as { buffer: Uint8Array }).buffer)
        : Buffer.alloc(0);
  if (buffer.byteLength === 0) return null;
  const contentType =
    (pose === 'closed'
      ? tc.closedContentType
      : pose === 'half'
        ? tc.halfContentType
        : tc.openContentType) || 'image/png';
  return { buffer, contentType };
}

export function extractProfileAvatarBinary(
  profile: Pick<IUserProfile, 'avatarData' | 'avatarContentType'> | undefined | null,
): { buffer: Buffer; contentType: string } | null {
  if (!profile?.avatarData) return null;
  const rawData: unknown = profile.avatarData;
  const buffer = Buffer.isBuffer(rawData)
    ? rawData
    : rawData instanceof Uint8Array
      ? Buffer.from(rawData)
      : (rawData as unknown as { buffer?: Buffer | Uint8Array }).buffer
        ? Buffer.from((rawData as unknown as { buffer: Uint8Array }).buffer)
        : Buffer.alloc(0);
  if (buffer.byteLength === 0) return null;
  return {
    buffer,
    contentType: profile.avatarContentType || 'image/jpeg',
  };
}

const userProfileSchema = new Schema<IUserProfile>(
  {
    userId: { type: String, required: true, unique: true, index: true },
    phone: { type: String, default: '' },
    bio: { type: String, default: '' },
    avatarUrl: { type: String, default: '' },
    avatarData: { type: Buffer },
    avatarContentType: { type: String, default: '' },
    timezone: { type: String, default: '' },
    longVideoImagesPerMinute: { type: Number, enum: [6, 8, 10], default: 6 },
    longVideoSubtitleStyle: {
      type: String,
      enum: ['pill', 'yellow', 'outline', 'ocean', 'gold', 'none'],
      default: 'pill',
    },
    longVideoResolution: {
      type: String,
      enum: ['720p', '1080p'],
      default: '720p',
    },
    socialLinks: { type: socialLinksSchema, default: () => ({}) },
    talkingCharacter: { type: talkingCharacterSchema, default: () => ({}) },
  },
  { timestamps: true },
);

export const UserProfile: Model<IUserProfile> =
  (mongoose.models.UserProfile as Model<IUserProfile>) ||
  mongoose.model<IUserProfile>('UserProfile', userProfileSchema);
