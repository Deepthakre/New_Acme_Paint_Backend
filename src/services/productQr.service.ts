import type { ClientSession, HydratedDocument } from 'mongoose';
import { ApiError } from '../utils/ApiError';
import { extractScannedId, extractScannedQr, verifyQrString } from '../utils/ids';
import { Product, type IProduct } from '../models/Product';

export function assertCurrentBucketQr(product: IProduct, raw: string): void {
  const qrString = extractScannedQr(raw);
  if (!qrString.includes('.')) {
    if ((product.qrVersion ?? 0) > 0) throw ApiError.conflict('This sticker was replaced. Scan the current QR sticker.');
    return;
  }

  const verified = verifyQrString(qrString);
  if (!verified.valid || verified.id !== product.qr) throw ApiError.badRequest('This QR signature is invalid.');
  if (verified.version !== (product.qrVersion ?? 0) || qrString !== product.qrString) {
    throw ApiError.conflict('This sticker was replaced. Scan the current QR sticker.');
  }
}

export async function findScannedBucket(raw: string, session?: ClientSession): Promise<HydratedDocument<IProduct>> {
  const qrString = extractScannedQr(raw);
  const qr = extractScannedId(qrString);
  const query = Product.findOne({ qr });
  if (session) query.session(session);
  const product = await query;
  if (!product) throw ApiError.notFound('QR not found.');
  assertCurrentBucketQr(product, qrString);
  return product;
}
