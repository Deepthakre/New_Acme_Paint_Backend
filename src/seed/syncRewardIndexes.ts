/**
 * Production runs with autoIndex OFF, so all declared model indexes must be built during deployment:
 *
 *     npm run db:indexes
 *
 * Unique indexes are required for authentication, stock identity, and reward idempotency.
 */
import { AccessoryItem } from '../models/AccessoryItem';
import { AuditLog } from '../models/AuditLog';
import { Batch } from '../models/Batch';
import { Carton } from '../models/Carton';
import { connectDb, disconnectDb } from '../config/db';
import { LedgerEntry } from '../models/LedgerEntry';
import { Order } from '../models/Order';
import { Product } from '../models/Product';
import { ProductCatalogItem } from '../models/ProductCatalogItem';
import { Painter } from '../models/Painter';
import { PainterOtp } from '../models/PainterOtp';
import { RewardRate } from '../models/RewardRate';
import { RewardBarcode } from '../models/RewardBarcode';
import { RewardClaim } from '../models/RewardClaim';
import { User } from '../models/User';
import { Voucher } from '../models/Voucher';
import { VoucherOtp } from '../models/VoucherOtp';

async function main() {
  await connectDb();
  for (const m of [
    AccessoryItem,
    AuditLog,
    Batch,
    Carton,
    LedgerEntry,
    Order,
    Painter,
    PainterOtp,
    Product,
    ProductCatalogItem,
    RewardRate,
    RewardBarcode,
    RewardClaim,
    User,
    Voucher,
    VoucherOtp,
  ]) {
    await m.createIndexes();
    console.log(`indexes ready: ${m.collection.name}`);
  }
  await disconnectDb();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
