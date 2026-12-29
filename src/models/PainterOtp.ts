import { Schema, model } from 'mongoose';

export interface IPainterOtp {
  mobile: string;
  requestId?: string | null;
  idempotencyKey?: string;
  requestedAt: Date;
  expiresAt: Date;
}

const schema = new Schema<IPainterOtp>(
  {
    mobile: { type: String, required: true, unique: true, index: true },
    requestId: { type: String, default: null },
    idempotencyKey: { type: String },
    requestedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
  },
  { timestamps: true }
);

export const PainterOtp = model<IPainterOtp>('PainterOtp', schema);
