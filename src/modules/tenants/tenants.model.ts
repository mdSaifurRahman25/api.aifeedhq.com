import mongoose, { Document, Model, Schema } from 'mongoose';

export type TenantStatus = 'active' | 'suspended';
export type TenantCurrency = 'BDT' | 'USD';
export type TenantRole = 'TENANT_ADMIN' | 'TENANT_MEMBER';
export type MemberStatus = 'active' | 'invited';

export interface ITenant extends Document {
  name: string;
  slug: string;
  status: TenantStatus;
  ownerUserId: string;
  billingEmail: string;
  preferredCurrency: TenantCurrency;
  createdAt: Date;
  updatedAt: Date;
}

const tenantSchema = new Schema<ITenant>(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    status: {
      type: String,
      required: true,
      enum: ['active', 'suspended'],
      default: 'active',
      index: true,
    },
    ownerUserId: { type: String, required: true, index: true },
    billingEmail: { type: String, default: '', trim: true, lowercase: true },
    preferredCurrency: {
      type: String,
      enum: ['BDT', 'USD'],
      default: 'BDT',
    },
  },
  {
    timestamps: true,
    collection: 'tenants',
  },
);

export const Tenant: Model<ITenant> =
  (mongoose.models.Tenant as Model<ITenant>) ||
  mongoose.model<ITenant>('Tenant', tenantSchema);

export interface ITenantMember extends Document {
  tenantId: string;
  userId: string;
  email: string;
  role: TenantRole;
  status: MemberStatus;
  invitedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const tenantMemberSchema = new Schema<ITenantMember>(
  {
    tenantId: { type: String, required: true, index: true },
    userId: { type: String, default: '', index: true },
    email: { type: String, default: '', trim: true, lowercase: true, index: true },
    role: {
      type: String,
      required: true,
      enum: ['TENANT_ADMIN', 'TENANT_MEMBER'],
      default: 'TENANT_MEMBER',
    },
    status: {
      type: String,
      required: true,
      enum: ['active', 'invited'],
      default: 'active',
    },
    invitedBy: { type: String, default: '' },
  },
  {
    timestamps: true,
    collection: 'tenant_members',
  },
);

tenantMemberSchema.index(
  { tenantId: 1, userId: 1 },
  { unique: true, partialFilterExpression: { userId: { $gt: '' } } },
);
tenantMemberSchema.index(
  { tenantId: 1, email: 1 },
  { unique: true, partialFilterExpression: { email: { $gt: '' } } },
);

export const TenantMember: Model<ITenantMember> =
  (mongoose.models.TenantMember as Model<ITenantMember>) ||
  mongoose.model<ITenantMember>('TenantMember', tenantMemberSchema);
