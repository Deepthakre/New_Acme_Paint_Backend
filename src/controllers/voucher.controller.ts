import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { Voucher } from '../models/Voucher';
import { VoucherOtp } from '../models/VoucherOtp';
import { User } from '../models/User';
import { nextSeq } from '../models/Counter';
import { nextVoucherId } from '../utils/ids';
import { parsePagination, paginate } from '../utils/pagination';
import { nowStr } from '../services/invoice.service';
import { sendDiOtp, verifyDiOtp } from '../services/sms.service';
import { env } from '../config/env';

const OTP_TTL_MS = 5 * 60 * 1000;

/**
 * Sends a one-time code to the logged-in dealer's OWN registered mobile
 * (taken from the account, never from the request). DiOTP generates and
 * verifies the OTP; the application stores only request metadata.
 */
export const sendVoucherOtp = asyncHandler(async (req: Request, res: Response) => {
  const user = await User.findById(req.user!.id).select('mobile');
  if (!user?.mobile) throw ApiError.badRequest('Add a mobile number to your account before redeeming vouchers.');

  const previous = await VoucherOtp.findOne({ userId: req.user!.id }).select('requestId idempotencyKey').lean();
  const requestedAt = new Date();
  const idempotencyKey = previous && !previous.requestId && previous.idempotencyKey ? previous.idempotencyKey : randomUUID();
  await VoucherOtp.findOneAndUpdate(
    { userId: req.user!.id },
    {
      $set: { userId: req.user!.id, mobile: user.mobile, requestId: null, idempotencyKey, requestedAt, expiresAt: new Date(requestedAt.getTime() + OTP_TTL_MS) },
      $unset: { codeHash: 1, attempts: 1 },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true, strict: false }
  );

  const sent = await sendDiOtp(user.mobile, idempotencyKey);
  const saved = await VoucherOtp.updateOne(
    { userId: req.user!.id, idempotencyKey },
    { $set: { requestId: sent.requestId, expiresAt: sent.expiresAt } }
  );
  if (!saved.matchedCount) throw ApiError.conflict('OTP request changed before it could be saved. Please send a new OTP.');

  res.json({ success: true, data: { sent: true, expiresInSeconds: OTP_TTL_MS / 1000 } });
});

export const redeemVoucher = asyncHandler(async (req: Request, res: Response) => {
  const { code, discount, otp } = req.body as { code: string; discount: number; otp: string };
  const userId = req.user!.id;

  // Dealer identity and mobile come from the authenticated account, not the request body.
  const user = await User.findById(userId).select('name businessName mobile');
  if (!user) throw ApiError.unauthorized();
  const dealer = user.businessName || user.name;

  if (discount > env.VOUCHER_MAX_DISCOUNT) {
    throw ApiError.badRequest(`Discount cannot exceed ₹${env.VOUCHER_MAX_DISCOUNT} per voucher.`);
  }

  // ---- verify OTP (server-side, attempt-limited, single use) ----
  const record = await VoucherOtp.findOne({ userId }).select('_id mobile requestId expiresAt').lean();
  if (!record || record.expiresAt.getTime() < Date.now() || record.mobile !== user.mobile) {
    throw ApiError.badRequest('OTP expired or not requested. Please request a new one.');
  }
  if (!record.requestId) throw ApiError.badRequest('OTP is not ready for verification. Please request a new one.');
  await verifyDiOtp(record.requestId, otp);
  // Consume it atomically: a replayed request finds nothing to delete.
  const consumed = await VoucherOtp.findOneAndDelete({ _id: record._id, userId, requestId: record.requestId });
  if (!consumed) throw ApiError.badRequest('This OTP has already been used.');

  const seq = await nextSeq('voucher');
  const voucher = await Voucher.create({
    id: nextVoucherId(seq),
    dealer,
    mobile: record.mobile,
    code,
    discount,
    status: 'REDEEMED',
    date: nowStr(),
  });
  res.status(201).json({ success: true, data: voucher.toJSON() });
});

export const listVouchers = asyncHandler(async (req: Request, res: Response) => {
  const params = parsePagination(req.query as Record<string, unknown>);
  const filter = { dealer: req.params.dealer };
  const result = await paginate(Voucher.find(filter), Voucher.countDocuments(filter), params);
  res.json({ success: true, ...result });
});
