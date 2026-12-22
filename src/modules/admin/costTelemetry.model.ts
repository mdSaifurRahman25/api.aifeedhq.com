import mongoose, { Document, Model, Schema } from 'mongoose';

export interface ICostTelemetryItem {
  component: 'image' | 'tts' | 'llm' | 'stt';
  provider: string;
  model: string;
  units: number;
  unitLabel: string;
  costUsd: number;
  isEstimated: boolean;
}

export interface IAiCostTelemetryLog extends Document {
  tenantId: string;
  userId: string;
  workspaceId: string;
  postLogId: string;
  postType: string;
  action: string;
  topic: string;
  creditsCharged: number;
  totalCostUsd: number;
  costIsEstimated: boolean;
  imageCostUsd: number;
  ttsCostUsd: number;
  textCostUsd: number;
  sttCostUsd: number;
  items: ICostTelemetryItem[];
  createdAt: Date;
  updatedAt: Date;
}

const costTelemetryItemSchema = new Schema<ICostTelemetryItem>(
  {
    component: {
      type: String,
      required: true,
      enum: ['image', 'tts', 'llm', 'stt'],
    },
    provider: { type: String, default: '' },
    model: { type: String, default: '' },
    units: { type: Number, default: 1 },
    unitLabel: { type: String, default: 'unit' },
    costUsd: { type: Number, default: 0 },
    isEstimated: { type: Boolean, default: true },
  },
  { _id: false },
);

const aiCostTelemetryLogSchema = new Schema<IAiCostTelemetryLog>(
  {
    tenantId: { type: String, required: true, index: true },
    userId: { type: String, default: '', index: true },
    workspaceId: { type: String, default: '' },
    postLogId: { type: String, default: '', index: true },
    postType: { type: String, required: true, index: true },
    action: { type: String, required: true },
    topic: { type: String, default: '' },
    creditsCharged: { type: Number, default: 0, min: 0 },
    totalCostUsd: { type: Number, default: 0, min: 0 },
    costIsEstimated: { type: Boolean, default: true },
    imageCostUsd: { type: Number, default: 0, min: 0 },
    ttsCostUsd: { type: Number, default: 0, min: 0 },
    textCostUsd: { type: Number, default: 0, min: 0 },
    sttCostUsd: { type: Number, default: 0, min: 0 },
    items: { type: [costTelemetryItemSchema], default: [] },
  },
  {
    timestamps: true,
    collection: 'ai_cost_telemetry_logs',
  },
);

aiCostTelemetryLogSchema.index({ tenantId: 1, createdAt: -1 });
aiCostTelemetryLogSchema.index({ createdAt: -1 });

export const AiCostTelemetryLog: Model<IAiCostTelemetryLog> =
  (mongoose.models.AiCostTelemetryLog as Model<IAiCostTelemetryLog>) ||
  mongoose.model<IAiCostTelemetryLog>('AiCostTelemetryLog', aiCostTelemetryLogSchema);
