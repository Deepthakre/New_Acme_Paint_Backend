import { Schema, model, type Types } from 'mongoose';

/**
 * INACTIVE - printed but not yet activated by an admin scan
 * ACTIVE  - activated, sitting inside a bucket, waiting to be claimed
 * CLAIMED - a painter scanned it (the money side lives in RewardClaim)
 * VOID    - cancelled by the admin (lost / damaged / wrong sheet)
 */
export type RewardBarcodeStatus = 'INACTIVE' | 'ACTIVE' | 'CLAIMED' | 'VOID';

export interface IRewardBarcode {
  _id: Types.ObjectId;
  /** Printed next to the QR. Not secret. Lets the admin find / void one specific sticker. */
  serial: string;
  /** HMAC of the secret code inside the QR. The plain code is NEVER stored. */
  codeHash: string;
  /** Bucket business ID (Product.qr); absent only on legacy standalone coupons. */
  bucketId?: string;
  /** Bucket size this sticker goes into - decides the reward amount. */
  size: string;
  /** Free-text name of the print run, e.g. "Oct-2026 run 1". */
  batchLabel: string;
  status: RewardBarcodeStatus;
  claimedAt: Date | null;
  claimedByMobile: string | null;
  voidReason: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IRewardBarcode>(
  {
    serial: { type: String, required: true, unique: true, index: true },
    codeHash: { type: String, required: true, unique: true, index: true },
    bucketId: { type: String, required: true, unique: true, sparse: true },
    size: { type: String, required: true, index: true },
    batchLabel: { type: String, default: '', index: true },
    status: { type: String, enum: ['INACTIVE', 'ACTIVE', 'CLAIMED', 'VOID'], default: 'INACTIVE', index: true },
    claimedAt: { type: Date, default: null },
    claimedByMobile: { type: String, default: null },
    voidReason: { type: String, default: null },
    createdBy: { type: String, required: true },
  },
  { timestamps: true }
);

schema.set('toJSON', {
  transform: (_d, ret) => {
    const json = ret as unknown as Record<string, unknown>;
    delete json._id;
    delete json.__v;
    delete json.codeHash;
    return json;
  },
});

export const RewardBarcode = model<IRewardBarcode>('RewardBarcode', schema);
