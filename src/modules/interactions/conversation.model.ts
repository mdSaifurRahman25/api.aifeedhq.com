import mongoose, { Document, Model, Schema } from 'mongoose';

export interface IConversationTurn {
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
}

export interface IMessengerConversation extends Document {
  tenantId: string;
  userId: string;
  pageId: string;
  senderId: string;
  messages: IConversationTurn[];
  createdAt: Date;
  updatedAt: Date;
}

const conversationTurnSchema = new Schema<IConversationTurn>(
  {
    role: { type: String, required: true, enum: ['user', 'assistant'] },
    content: { type: String, required: true },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false },
);

const messengerConversationSchema = new Schema<IMessengerConversation>(
  {
    tenantId: { type: String, default: '', index: true },
    userId: { type: String, required: true },
    pageId: { type: String, required: true },
    senderId: { type: String, required: true },
    messages: { type: [conversationTurnSchema], default: [] },
  },
  {
    timestamps: true,
    collection: 'messenger_conversations',
  },
);

messengerConversationSchema.index({ userId: 1, pageId: 1, senderId: 1 }, { unique: true });

export const MessengerConversation: Model<IMessengerConversation> =
  (mongoose.models.MessengerConversation as Model<IMessengerConversation>) ||
  mongoose.model<IMessengerConversation>(
    'MessengerConversation',
    messengerConversationSchema,
  );
