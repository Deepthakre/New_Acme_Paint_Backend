import { Schema, model } from 'mongoose';

export interface IVoucherOtp {
  userId: string;
  mobile: string;
  requestId?: string | null;
  idempotencyKey?: string;
  requestedAt: Date;
  expiresAt: Date;
}

const schema = new Schema<IVoucherOtp>(
  {
    userId: { type: String, required: true, unique: true, index: true },
    mobile: { type: String, required: true },
    requestId: { type: String, default: null },
    idempotencyKey: { type: String },
    requestedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
  },
  { timestamps: true }
);

export const VoucherOtp = model<IVoucherOtp>('VoucherOtp', schema);
