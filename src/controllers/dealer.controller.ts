import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { Product } from '../models/Product';
import { LedgerEntry, type LedgerEntryType } from '../models/LedgerEntry';
import { Order } from '../models/Order';
import { User } from '../models/User';
import { parsePagination, paginate } from '../utils/pagination';
import { nowStr } from '../services/invoice.service';
import { findScannedBucket } from '../services/productQr.service';

export const getDealerStock = asyncHandler(async (req: Request, res: Response) => {
  const params = parsePagination(req.query as Record<string, unknown>);
  const filter = { status: 'DEALER' as const, holder: req.params.dealer };
  const result = await paginate(Product.find(filter), Product.countDocuments(filter), params);
  res.json({ success: true, ...result });
});

export const getInvoiceById = asyncHandler(async (req: Request, res: Response) => {
  const invoice = await LedgerEntry.findOne({ invoiceId: req.params.invoiceId }).lean();
  if (invoice && req.user?.role === 'dealer' && !req.user.dealerNames.includes(invoice.dealer)) {
    throw ApiError.forbidden('You can only access your own invoices.');
  }
  res.json({ success: true, data: invoice || null });
});

export const sellToCustomer = asyncHandler(async (req: Request, res: Response) => {
  const { qr, dealer, customerName } = req.body;
  const product = await findScannedBucket(qr);
  const sold = await Product.findOneAndUpdate(
    { _id: product._id, status: 'DEALER', holder: dealer, dealer },
    {
      $set: { status: 'SOLD', holder: customerName || 'Walk-in Customer' },
      $push: { log: { event: `SOLD to ${customerName || 'Walk-in Customer'}`, who: dealer, time: nowStr(), ts: Date.now() } },
    },
    { returnDocument: 'after', runValidators: true }
  );
  if (!sold) throw ApiError.conflict('This unit is no longer in your dealer stock.');
  res.json({ success: true, data: sold.toJSON() });
});

export const processReturn = asyncHandler(async (req: Request, res: Response) => {
  const { qr, reason, condition, dealer } = req.body;
  const product = await findScannedBucket(qr);
  const returned = await Product.findOneAndUpdate(
    { _id: product._id, status: 'SOLD', dealer },
    {
      $set: { status: condition === 'resellable' ? 'DEALER' : 'RETURNED', holder: dealer },
      $push: { log: { event: `RETURNED (${reason}, ${condition})`, who: dealer, time: nowStr() } },
    },
    { returnDocument: 'after', runValidators: true }
  );
  if (!returned) throw ApiError.conflict('Only a bucket sold by your dealer account can be returned.');
  res.json({ success: true, data: returned.toJSON() });
});

export const listKnownDealerNames = asyncHandler(async (_req: Request, res: Response) => {
  const dealerUsers = await User.find({ role: 'dealer' }).select('businessName').lean();
  const names = new Set(dealerUsers.map((user) => user.businessName).filter(Boolean) as string[]);
  res.json({ success: true, data: [...names] });
});

async function computeDealerBalance(dealer: string) {
  const totals = await LedgerEntry.aggregate<{ _id: LedgerEntryType; total: number }>([
    { $match: { dealer } },
    { $group: { _id: '$type', total: { $sum: '$amount' } } },
  ]);
  const billed = totals.find((row) => row._id === 'CHARGE')?.total ?? 0;
  const paid = totals.find((row) => row._id === 'PAYMENT')?.total ?? 0;
  return { billed, paid, outstanding: billed - paid };
}

export const getDealerBalance = asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await computeDealerBalance(req.params.dealer) });
});

export const getDealerPurchaseHistory = asyncHandler(async (req: Request, res: Response) => {
  const dealer = req.params.dealer;
  const [orders, ledger, balance] = await Promise.all([
    Order.find({ dealer }).sort('-createdAt').lean(),
    LedgerEntry.find({ dealer }).sort('-createdAt').lean(),
    computeDealerBalance(dealer),
  ]);
  const invoices = ledger.filter((l) => l.type === 'CHARGE');
  const payments = ledger.filter((l) => l.type === 'PAYMENT');

  const invoiceDatesAsc = invoices.map((i) => i.date).slice().reverse();
  const duration = invoiceDatesAsc.length
    ? { firstInvoiceDate: invoiceDatesAsc[0], lastInvoiceDate: invoiceDatesAsc[invoiceDatesAsc.length - 1], invoiceCount: invoices.length }
    : null;

  const rateHistory: Array<{ product: string; size: string; qty: number; mrp: number; invoiceId?: string; date: string }> = [];
  invoices.forEach((inv) => {
    (inv.items || []).forEach((it) => {
      rateHistory.push({ product: it.product, size: it.size, qty: it.qty, mrp: it.mrp, invoiceId: inv.invoiceId, date: inv.date });
    });
  });

  res.json({ success: true, data: { orders, ledger, invoices, payments, balance, duration, rateHistory } });
});

export const getAllDealersPaymentStatus = asyncHandler(async (req: Request, res: Response) => {
  const params = parsePagination(req.query as Record<string, unknown>);
  const dealerUsers = await User.find({ role: 'dealer' }).select('businessName').lean();
  const names = [...new Set(dealerUsers.map((u) => u.businessName).filter(Boolean))] as string[];
  const ledgerTotals = names.length
    ? await LedgerEntry.aggregate<{ _id: { dealer: string; type: LedgerEntryType }; total: number }>([
        { $match: { dealer: { $in: names } } },
        { $group: { _id: { dealer: '$dealer', type: '$type' }, total: { $sum: '$amount' } } },
      ])
    : [];
  const totalsByDealer = new Map<string, { billed: number; paid: number }>();
  for (const row of ledgerTotals) {
    const totals = totalsByDealer.get(row._id.dealer) ?? { billed: 0, paid: 0 };
    if (row._id.type === 'CHARGE') totals.billed = row.total;
    if (row._id.type === 'PAYMENT') totals.paid = row.total;
    totalsByDealer.set(row._id.dealer, totals);
  }

  const rows = names.map((dealer) => {
    const { billed, paid } = totalsByDealer.get(dealer) ?? { billed: 0, paid: 0 };
    return { dealer, billed, paid, outstanding: billed - paid };
  });
  const { page, limit } = params;
  const start = (page - 1) * limit;
  const pageData = rows.slice(start, start + limit);
  const totalItems = rows.length;
  const totalPages = Math.max(Math.ceil(totalItems / limit), 1);

  res.json({
    success: true,
    data: pageData,
    pagination: { page, limit, totalItems, totalPages, hasNextPage: page < totalPages, hasPrevPage: page > 1 },
  });
});
