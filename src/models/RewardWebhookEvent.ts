import { Schema, model } from 'mongoose';

interface IRewardWebhookEvent {
  eventId: string;
  event: string;
  gatewayPayoutId: string;
  createdAt: Date;
}

const schema = new Schema<IRewardWebhookEvent>(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    event: { type: String, required: true },
    gatewayPayoutId: { type: String, required: true, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export const RewardWebhookEvent = model<IRewardWebhookEvent>('RewardWebhookEvent', schema);
