import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { Painter } from '../models/Painter';
import { PainterOtp } from '../models/PainterOtp';
import { sendDiOtp, verifyDiOtp } from '../services/sms.service';
import { checkCode, claimReward, listClaimsForMobile, messageFor } from '../services/reward.service';
import { retryFailedClaim } from '../services/rewardPayout.service';
import { PAINTER_SESSION_SECONDS, signPainterToken, signDeviceToken, isTrustedDevice } from '../utils/painterToken';

const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_RESEND_MS = 30 * 1000;
function deviceIdFrom(req: Request): string | null {
  const raw = req.headers['x-device-id'];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v && /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : null;
}

const sessionFor = (mobile: string, painter: { name: string; city: string; upiId: string } | null) => ({
  sessionToken: signPainterToken(mobile),
  expiresInSeconds: PAINTER_SESSION_SECONDS,
  painter: painter ? { name: painter.name, city: painter.city, upiId: painter.upiId } : null,
});

async function completeOtpSend(mobile: string, idempotencyKey: string): Promise<Date> {
  const sent = await sendDiOtp(mobile, idempotencyKey);
  const saved = await PainterOtp.updateOne(
    { mobile, idempotencyKey },
    { $set: { requestId: sent.requestId, expiresAt: sent.expiresAt } }
  );
  if (!saved.matchedCount) throw ApiError.conflict('OTP request changed before it could be saved. Please try again.');
  return sent.expiresAt;
}

/** Step 1: registered painter on an already verified phone -> session at once. Everyone else gets an OTP. */
export const sendOtp = asyncHandler(async (req: Request, res: Response) => {
  const { mobile, deviceToken } = req.body as { mobile: string; deviceToken?: string };

  const prior = await PainterOtp.findOne({ mobile }).select('requestedAt requestId idempotencyKey').lean();
  if (prior && Date.now() - prior.requestedAt.getTime() < OTP_RESEND_MS) throw ApiError.tooMany('Please wait 30 seconds before requesting another OTP.');
  const existing = await Painter.findOne({ mobile }).select('name city upiId status').lean();
  if (existing?.status === 'BLOCKED') throw ApiError.forbidden('This account has been blocked. Please contact support.');
  if (existing && isTrustedDevice(deviceToken, mobile)) {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: { sent: false, session: sessionFor(mobile, existing) } });
    return;
  }

  const now = new Date();
  const idempotencyKey = prior && !prior.requestId && prior.idempotencyKey ? prior.idempotencyKey : randomUUID();
  await PainterOtp.findOneAndUpdate(
    { mobile },
    {
      $set: { mobile, requestId: null, idempotencyKey, requestedAt: now, expiresAt: new Date(now.getTime() + OTP_TTL_MS) },
      $unset: { codeHash: 1, attempts: 1 },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true, strict: false }
  );
  const expiresAt = await completeOtpSend(mobile, idempotencyKey);
  res.json({ success: true, data: { sent: true, expiresInSeconds: Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 1000)) } });
});

export const resendOtp = asyncHandler(async (req: Request, res: Response) => {
  const { mobile } = req.body as { mobile: string };
  const record = await PainterOtp.findOne({ mobile }).select('_id requestedAt expiresAt requestId idempotencyKey').lean();
  const now = Date.now();
  const isActive = Boolean(record && record.expiresAt.getTime() >= now);
  if (isActive && record && now - record.requestedAt.getTime() < OTP_RESEND_MS) {
    throw ApiError.tooMany('Please wait 30 seconds before requesting another OTP.');
  }

  const painter = await Painter.findOne({ mobile }).select('status').lean();
  if (painter?.status === 'BLOCKED') throw ApiError.forbidden('This account has been blocked. Please contact support.');

  const requestedAt = new Date();
  const idempotencyKey = isActive && record && !record.requestId && record.idempotencyKey
    ? record.idempotencyKey
    : randomUUID();
  const update = {
    $set: {
      mobile,
      requestId: null,
      idempotencyKey,
      requestedAt,
      expiresAt: new Date(requestedAt.getTime() + OTP_TTL_MS),
    },
    $unset: { codeHash: 1, attempts: 1 },
  };
  const reserved = record
    ? await PainterOtp.findOneAndUpdate(
        { _id: record._id, requestedAt: record.requestedAt },
        update,
        { returnDocument: 'after', strict: false }
      )
    : await PainterOtp.findOneAndUpdate(
        { mobile },
        update,
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true, strict: false }
      );
  if (!reserved) throw ApiError.tooMany('Please wait before requesting another OTP.');

  const expiresAt = await completeOtpSend(mobile, idempotencyKey);
  res.json({ success: true, data: { sent: true, expiresInSeconds: Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 1000)) } });
});

/** Step 2: verify the OTP -> a short-lived session token + the painter's saved details (to pre-fill the form). */
export const verifyOtp = asyncHandler(async (req: Request, res: Response) => {
  const { mobile, otp } = req.body as { mobile: string; otp: string };

  const record = await PainterOtp.findOne({ mobile }).select('_id requestId expiresAt');
  if (!record || record.expiresAt.getTime() < Date.now()) throw ApiError.badRequest('OTP expired or not requested. Please request a new one.');
  if (!record.requestId) throw ApiError.badRequest('OTP is not ready for verification. Please request a new one.');

  await verifyDiOtp(record.requestId, otp);

  const consumed = await PainterOtp.findOneAndDelete({ _id: record._id, requestId: record.requestId });
  if (!consumed) throw ApiError.badRequest('This OTP has already been used.');

  const painter = await Painter.findOne({ mobile }).select('name city upiId status').lean();
  if (painter?.status === 'BLOCKED') throw ApiError.forbidden('This account has been blocked. Please contact support.');

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    success: true,
    data: { ...sessionFor(mobile, painter), deviceToken: signDeviceToken(mobile) },
  });
});

/** Step 3: "this sticker is worth ₹X" - before the painter types their details. */
export const check = asyncHandler(async (req: Request, res: Response) => {
  const result = await checkCode(req.body.code);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: result });
});

/** Step 4: claim. The money is sent to the UPI ID automatically. */
export const claim = asyncHandler(async (req: Request, res: Response) => {
  const outcome = await claimReward({
    mobile: req.painterMobile!,
    rawCode: req.body.code,
    name: req.body.name,
    city: req.body.city,
    upiId: req.body.upiId,
    ip: req.ip ?? null,
    deviceId: deviceIdFrom(req),
  });
  res.setHeader('Cache-Control', 'no-store');
  res.status(201).json({ success: true, data: outcome });
});

/** The painter's own reward history. */
export const myClaims = asyncHandler(async (req: Request, res: Response) => {
  const { page, limit } = req.query as unknown as { page: number; limit: number };
  const result = await listClaimsForMobile(req.painterMobile!, page, limit);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, ...result });
});

/** The payout failed (usually a wrong UPI ID): fix it and send again. */
export const retryClaim = asyncHandler(async (req: Request, res: Response) => {
  const c = await retryFailedClaim({ claimId: req.params.id, mobile: req.painterMobile!, upiId: req.body.upiId, ip: req.ip ?? null });
  res.json({
    success: true,
    data: {
      claimId: c.id,
      status: c.status,
      amountPaise: c.amountPaise,
      size: c.size,
      bucketId: c.bucketId,
      dealer: c.dealer,
      upiId: c.upiId,
      failureReason: c.failureReason,
      message: messageFor(c),
    },
  });
});