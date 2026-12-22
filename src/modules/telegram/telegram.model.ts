import mongoose, { Document, Model, Schema } from 'mongoose';

export interface ITelegramVerificationToken extends Document {
  userId: string;
  tenantId: string;
  tokenHash: string;
  expiresAt: Date;
  usedAt: Date | null;
  telegramUserId: string;
  createdAt: Date;
  updatedAt: Date;
}

const telegramVerificationTokenSchema = new Schema<ITelegramVerificationToken>(
  {
    userId: { type: String, required: true, index: true },
    tenantId: { type: String, required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true, index: true },
    usedAt: { type: Date, default: null },
    telegramUserId: { type: String, default: '' },
  },
  { timestamps: true, collection: 'telegram_verification_tokens' },
);

export const TelegramVerificationToken: Model<ITelegramVerificationToken> =
  (mongoose.models.TelegramVerificationToken as Model<ITelegramVerificationToken>) ||
  mongoose.model<ITelegramVerificationToken>(
    'TelegramVerificationToken',
    telegramVerificationTokenSchema,
  );

export interface ITelegramBonusClaim extends Document {
  userId: string;
  tenantId: string;
  telegramUserId: string;
  telegramUsername: string;
  telegramFirstName: string;
  channelId: string;
  creditsGranted: number;
  claimedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const telegramBonusClaimSchema = new Schema<ITelegramBonusClaim>(
  {
    userId: { type: String, required: true, unique: true },
    tenantId: { type: String, required: true, index: true },
    telegramUserId: { type: String, required: true, unique: true },
    telegramUsername: { type: String, default: '' },
    telegramFirstName: { type: String, default: '' },
    channelId: { type: String, required: true },
    creditsGranted: { type: Number, required: true, min: 1 },
    claimedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: 'telegram_bonus_claims' },
);

export const TelegramBonusClaim: Model<ITelegramBonusClaim> =
  (mongoose.models.TelegramBonusClaim as Model<ITelegramBonusClaim>) ||
  mongoose.model<ITelegramBonusClaim>('TelegramBonusClaim', telegramBonusClaimSchema);

export interface ISignupBonusLock extends Document {
  emailHash: string;
  userId: string;
  reason: string;
  createdAt: Date;
}

const signupBonusLockSchema = new Schema<ISignupBonusLock>(
  {
    emailHash: { type: String, required: true, unique: true },
    userId: { type: String, default: '' },
    reason: { type: String, default: 'claimed' },
  },
  { timestamps: true, collection: 'signup_bonus_locks' },
);

export const SignupBonusLock: Model<ISignupBonusLock> =
  (mongoose.models.SignupBonusLock as Model<ISignupBonusLock>) ||
  mongoose.model<ISignupBonusLock>('SignupBonusLock', signupBonusLockSchema);
