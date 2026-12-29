import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { Product } from '../models/Product';
import { Carton } from '../models/Carton';
import { Batch } from '../models/Batch';
import { User } from '../models/User';
import { extractScannedId, extractScannedQr } from '../utils/ids';
import { generateInvoiceForUnits, nowStr } from '../services/invoice.service';
import { parsePagination, paginate } from '../utils/pagination';
import { runInTransaction } from '../utils/txn';
import { assertCurrentBucketQr, findScannedBucket } from '../services/productQr.service';

function nowTs(): number {
  return Date.now();
}

function formatDuration(ms: number): string {
  if (ms <= 0) return '0m';
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const listProducts = asyncHandler(async (req: Request, res: Response) => {
  const params = parsePagination(req.query as Record<string, unknown>);
  const filter: Record<string, unknown> = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.batchId) filter.batchId = req.query.batchId;
  if (req.query.holder) filter.holder = req.query.holder;
  if (req.query.active !== undefined) filter.active = req.query.active === 'true';

  // Free-text search over QR / batch / product name (case-insensitive, contains).
  // The term is regex-escaped and length-capped so user input can't inject a pattern.
  const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 60) : '';
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    filter.$or = [{ qr: rx }, { batchId: rx }, { product: rx }];
  }

  const result = await paginate(Product.find(filter), Product.countDocuments(filter), params);
  res.json({ success: true, ...result });
});

export const getProductByQr = asyncHandler(async (req: Request, res: Response) => {
  const qrString = extractScannedQr(req.params.qr);
  const id = extractScannedId(qrString);
  const p = await Product.findOne({ qr: id });
  if (p) assertCurrentBucketQr(p, qrString);
  if (p && req.user?.role === 'dealer' && (p.status !== 'TRANSIT' || !req.user.dealerNames.includes(p.holder))) {
    throw ApiError.notFound('QR not found.');
  }
  res.json({ success: true, data: p ? { qr: p.qr, product: p.product, size: p.size, status: p.status, holder: p.holder } : null });
});

// ---------- ACTIVATION ----------
export const activateScan = asyncHandler(async (req: Request, res: Response) => {
  const qrString = extractScannedQr(req.body.qr);
  const raw = extractScannedId(qrString);
  const isCartonRef = raw.startsWith('CTN-');

  if (isCartonRef) {
    const carton = await Carton.findOne({ id: raw }).lean();
    if (!carton) throw ApiError.badRequest('Unknown carton QR.');
    const items = await Product.find({ qr: { $in: carton.qrList } }).select('_id qr');
    if (items.length !== carton.qrList.length) throw ApiError.internal('One or more buckets in this carton could not be found.');
    const time = nowStr();
    const activated = await Promise.all(items.map((p) =>
      Product.findOneAndUpdate(
        { _id: p._id, active: false },
        {
          $set: { active: true },
          $push: { log: { event: 'ACTIVATED — ready for dispatch', who: req.user?.username || 'Manufacturer', time } },
        },
        { returnDocument: 'after' }
      ).select('qr')
    ));
    const newlyActivated = activated.filter((product): product is NonNullable<typeof product> => product !== null);
    return res.json({
      success: true,
      data: { type: 'carton', id: carton.id, activated: newlyActivated.map((product) => product.qr), alreadyActive: items.length - newlyActivated.length },
    });
  }

  const product = await findScannedBucket(qrString);
  if (product.active) return res.json({ success: true, data: { type: 'single', activated: [], alreadyActive: 1 } });
  const activated = await Product.findOneAndUpdate(
    { _id: product._id, active: false, qrString: product.qrString },
    {
      $set: { active: true },
      $push: { log: { event: 'ACTIVATED — ready for dispatch', who: req.user?.username || 'Manufacturer', time: nowStr() } },
    },
    { returnDocument: 'after' }
  ).select('qr');
  if (activated) return res.json({ success: true, data: { type: 'single', activated: [activated.qr], alreadyActive: 0 } });
  const latest = await Product.findById(product._id).select('active');
  if (latest?.active) return res.json({ success: true, data: { type: 'single', activated: [], alreadyActive: 1 } });
  throw ApiError.conflict('This QR changed while it was being activated. Scan it again.');
});

export const deactivateProduct = asyncHandler(async (req: Request, res: Response) => {
  const product = await findScannedBucket(req.params.qr);
  if (!product.active) return res.json({ success: true, data: product.toJSON() });
  const deactivated = await Product.findOneAndUpdate(
    { _id: product._id, active: true, qrString: product.qrString },
    {
      $set: { active: false },
      $push: { log: { event: 'DEACTIVATED — reverted to inactive', who: req.user?.username || 'Manufacturer', time: nowStr() } },
    },
    { returnDocument: 'after' }
  );
  if (!deactivated) throw ApiError.conflict('The QR changed while it was being deactivated. Refresh and try again.');
  res.json({ success: true, data: deactivated.toJSON() });
});

// ---------- DISPATCH ----------
export const getDispatchOverview = asyncHandler(async (_req: Request, res: Response) => {
  const [batches, bucketCounts] = await Promise.all([
    Batch.find().lean(),
    Product.aggregate<{ _id: string; total: number; undispatched: number }>([
      {
        $group: {
          _id: '$batchId',
          total: { $sum: 1 },
          undispatched: { $sum: { $cond: [{ $eq: ['$status', 'FACTORY'] }, 1, 0] } },
        },
      },
    ]),
  ]);
  const countsByBatch = new Map(bucketCounts.map((row) => [row._id, row]));
  const overview = batches.map((batch) => {
    const { total = 0, undispatched = 0 } = countsByBatch.get(batch.id) ?? {};
    const dispatched = total - undispatched;
    let dispatchStatus: 'NOT_DISPATCHED' | 'PARTIALLY_DISPATCHED' | 'FULLY_DISPATCHED' = 'NOT_DISPATCHED';
    if (dispatched > 0 && undispatched === 0) dispatchStatus = 'FULLY_DISPATCHED';
    else if (dispatched > 0) dispatchStatus = 'PARTIALLY_DISPATCHED';
    return { batchId: batch.id, product: batch.product, size: batch.size, mrp: batch.mrp, total, dispatched, undispatched, dispatchStatus };
  });
  res.json({ success: true, data: overview });
});

export const dispatchByQuantity = asyncHandler(async (req: Request, res: Response) => {
  const { batchId, qty, dealer } = req.body;
  if (!(await User.exists({ role: 'dealer', businessName: dealer }))) {
    throw ApiError.badRequest('Select a registered dealer.');
  }
  const moved = await runInTransaction(async (session) => {
    const available = await Product.find({ batchId, status: 'FACTORY', active: true })
      .sort({ qr: 1 })
      .limit(qty)
      .session(session ?? null);
    if (available.length < qty) {
      const inactiveCount = await Product.countDocuments({ batchId, status: 'FACTORY', active: false }).session(session ?? null);
      throw ApiError.badRequest(
        `Only ${available.length} activated unit(s) available in that batch.` +
          (inactiveCount ? ` ${inactiveCount} more exist but haven't been activated yet.` : '')
      );
    }

    const time = nowStr();
    const ts = nowTs();
    const result = await Product.updateMany(
      { _id: { $in: available.map((p) => p._id) }, status: 'FACTORY', active: true },
      {
        $set: { status: 'TRANSIT', holder: dealer, dealer },
        $push: { log: { event: `DISPATCHED to ${dealer}`, who: req.user?.username || 'Warehouse', time, ts } },
      },
      { session }
    );
    if (result.modifiedCount !== available.length) throw ApiError.conflict('Stock changed while dispatching. Refresh and try again.');
    return available.map((p) => p.qr);
  });
  res.json({ success: true, data: moved });
});

export const addDispatchScan = asyncHandler(async (req: Request, res: Response) => {
  const qrString = extractScannedQr(req.body.qr);
  const raw = extractScannedId(qrString);
  const isCartonRef = raw.startsWith('CTN-');

  if (isCartonRef) {
    const carton = await Carton.findOne({ id: raw }).lean();
    if (!carton) throw ApiError.badRequest('Unknown carton QR.');
    const items = await Product.find({ qr: { $in: carton.qrList } }).lean();
    if (items.length !== carton.qrList.length) throw ApiError.internal('One or more buckets in this carton could not be found.');
    const notInFactory = items.filter((p) => p.status !== 'FACTORY');
    if (notInFactory.length) throw ApiError.badRequest(`Carton has ${notInFactory.length} unit(s) not in factory stock.`);
    const notActive = items.filter((p) => !p.active);
    if (notActive.length) throw ApiError.badRequest(`Carton has ${notActive.length} unit(s) not yet activated — activate the batch first.`);
    return res.json({ success: true, data: { type: 'carton', id: carton.id, qrs: items.map((p) => p.qrString) } });
  }

  const product = await findScannedBucket(qrString);
  if (product.status !== 'FACTORY') throw ApiError.badRequest(`This unit is already ${product.status.toLowerCase()}, not in factory stock.`);
  if (!product.active) throw ApiError.badRequest('This unit has not been activated yet — activate it first.');
  res.json({ success: true, data: { type: 'single', qrs: [product.qrString] } });
});

export const confirmScanDispatch = asyncHandler(async (req: Request, res: Response) => {
  const { qrs, dealer } = req.body;
  if (!(await User.exists({ role: 'dealer', businessName: dealer }))) {
    throw ApiError.badRequest('Select a registered dealer.');
  }
  const normalizedQrs = qrs.map((qr: string) => extractScannedId(qr));
  if (new Set(normalizedQrs).size !== normalizedQrs.length) throw ApiError.badRequest('A bucket can only be dispatched once per request.');
  const moved = await runInTransaction(async (session) => {
    const products = await Product.find({ qr: { $in: normalizedQrs }, status: 'FACTORY', active: true }).session(session ?? null);
    if (products.length !== normalizedQrs.length) {
      throw ApiError.conflict('One or more scanned buckets are unavailable, inactive, or already dispatched.');
    }
    const productByQr = new Map(products.map((product) => [product.qr, product]));
    for (let index = 0; index < qrs.length; index++) {
      const product = productByQr.get(normalizedQrs[index]);
      if (!product) throw ApiError.conflict('One or more scanned buckets are unavailable.');
      assertCurrentBucketQr(product, qrs[index]);
    }
    const time = nowStr();
    const ts = nowTs();
    const result = await Product.updateMany(
      {
        $or: products.map((product) => ({ _id: product._id, qrString: product.qrString })),
        status: 'FACTORY',
        active: true,
      },
      {
        $set: { status: 'TRANSIT', holder: dealer, dealer },
        $push: { log: { event: `DISPATCHED to ${dealer} (scanned)`, who: req.user?.username || 'Warehouse', time, ts } },
      },
      { session }
    );
    if (result.modifiedCount !== products.length) throw ApiError.conflict('Stock changed while dispatching. Refresh and try again.');
    return products.map((p) => p.qr);
  });
  res.json({ success: true, data: moved });
});

// ---------- RECEIVE ----------
export const confirmReceipt = asyncHandler(async (req: Request, res: Response) => {
  const dealer = req.body.dealer as string;
  const qrs = req.body.qrs as string[];
  const normalizedQrs = qrs.map((qr: string) => extractScannedId(qr));
  if (new Set(normalizedQrs).size !== normalizedQrs.length) throw ApiError.badRequest('A bucket can only be received once per request.');
  const result = await runInTransaction(async (session) => {
    const scanned = await Product.find({ qr: { $in: normalizedQrs } }).session(session ?? null);
    if (scanned.length !== normalizedQrs.length) throw ApiError.conflict('One or more scanned buckets could not be found.');
    const scannedByQr = new Map(scanned.map((product) => [product.qr, product]));
    for (let index = 0; index < qrs.length; index++) {
      const product = scannedByQr.get(normalizedQrs[index]);
      if (!product || product.status !== 'TRANSIT' || product.holder !== dealer) {
        throw ApiError.conflict('One or more buckets are not in transit to your dealer account.');
      }
      assertCurrentBucketQr(product, qrs[index]);
    }

    const expected = await Product.find({ status: 'TRANSIT', holder: dealer }).session(session ?? null);
    const received = normalizedQrs.map((qr: string) => scannedByQr.get(qr)!);
    const receivedIds = received.map((product) => product._id);
    const shortage = expected.filter((product) => !receivedIds.some((id) => id.equals(product._id)));
    const time = nowStr();
    const ts = nowTs();

    if (received.length) {
      const updated = await Product.updateMany(
        { _id: { $in: receivedIds }, status: 'TRANSIT', holder: dealer },
        {
          $set: { status: 'DEALER', dealer },
          $push: { log: { event: `RECEIVED at ${dealer}`, who: dealer, time, ts } },
        },
        { session }
      );
      if (updated.modifiedCount !== received.length) throw ApiError.conflict('Stock changed while confirming receipt. Refresh and try again.');
    }
    if (shortage.length) {
      await Product.updateMany(
        { _id: { $in: shortage.map((product) => product._id) }, status: 'TRANSIT', holder: dealer },
        { $push: { log: { event: 'NOT SCANNED AT RECEIPT — possible shortage', who: dealer, time, ts } } },
        { session }
      );
    }

    const invoice = await generateInvoiceForUnits({
      dealer,
      units: received.map((product) => ({ product: product.product, size: product.size, batchId: product.batchId })),
      note: `Invoice for stock receipt (${received.length} unit(s))`,
      session,
    });
    if (invoice) {
      await Product.updateMany(
        { _id: { $in: receivedIds }, status: 'DEALER', holder: dealer },
        { $set: { invoiceId: invoice.invoiceId } },
        { session }
      );
    }
    return { received, shortage, invoice };
  });

  res.json({
    success: true,
    data: {
      received: result.received.map((p) => ({ qr: p.qr, product: p.product, size: p.size })),
      shortage: result.shortage.map((p) => ({ qr: p.qr, product: p.product, size: p.size })),
      invoice: result.invoice ? result.invoice.toJSON() : null,
    },
  });
});

export const getShortages = asyncHandler(async (req: Request, res: Response) => {
  const params = parsePagination(req.query as Record<string, unknown>);
  const filter = { status: 'TRANSIT' as const, 'log.event': { $regex: 'possible shortage' } };
  const result = await paginate(Product.find(filter), Product.countDocuments(filter), params);
  res.json({ success: true, ...result });
});

export const getPendingDeliveries = asyncHandler(async (req: Request, res: Response) => {
  const params = parsePagination(req.query as Record<string, unknown>);
  const filter = { status: 'TRANSIT' as const };
  type PendingDeliveryRecord = {
    qr: string;
    product: string;
    size: string;
    batchId: string;
    dealer: string;
    dispatchedAt?: string;
    dispatchTs?: number;
    flaggedShortage: boolean;
  };
  const [rows, totalItems] = await Promise.all([
    Product.aggregate<PendingDeliveryRecord>([
      { $match: filter },
      {
        $addFields: {
          dispatchLog: {
            $arrayElemAt: [
              {
                $filter: {
                  input: '$log',
                  as: 'entry',
                  cond: { $regexMatch: { input: '$$entry.event', regex: '^DISPATCHED' } },
                },
              },
              -1,
            ],
          },
          flaggedShortage: {
            $anyElementTrue: [
              {
                $map: {
                  input: '$log',
                  as: 'entry',
                  in: { $regexMatch: { input: '$$entry.event', regex: 'possible shortage' } },
                },
              },
            ],
          },
        },
      },
      { $sort: { 'dispatchLog.ts': 1, qr: 1 } },
      { $skip: (params.page - 1) * params.limit },
      { $limit: params.limit },
      {
        $project: {
          _id: 0,
          qr: 1,
          product: 1,
          size: 1,
          batchId: 1,
          dealer: '$holder',
          dispatchedAt: '$dispatchLog.time',
          dispatchTs: '$dispatchLog.ts',
          flaggedShortage: 1,
        },
      },
    ]),
    Product.countDocuments(filter),
  ]);

  const data = rows.map((row) => ({
    qr: row.qr,
    product: row.product,
    size: row.size,
    batchId: row.batchId,
    dealer: row.dealer,
    dispatchedAt: row.dispatchedAt || '—',
    duration: row.dispatchTs ? formatDuration(Date.now() - row.dispatchTs) : '—',
    flaggedShortage: row.flaggedShortage,
  }));

  const { page, limit } = params;
  const totalPages = Math.max(Math.ceil(totalItems / limit), 1);
  res.json({
    success: true,
    data,
    pagination: { page, limit, totalItems, totalPages, hasNextPage: page < totalPages, hasPrevPage: page > 1 },
  });
});

export const forceConfirmDelivery = asyncHandler(async (req: Request, res: Response) => {
  const qrs = req.body.qrs as string[];
  const confirmedBy = req.user?.username || 'Manufacturer';
  if (new Set<string>(qrs).size !== qrs.length) throw ApiError.badRequest('A bucket can only be confirmed once per request.');
  const result = await runInTransaction(async (session) => {
    const targets = await Product.find({ qr: { $in: qrs }, status: 'TRANSIT' }).session(session ?? null);
    if (!targets.length) throw ApiError.badRequest('None of the selected units are still awaiting delivery confirmation.');
    if (targets.length !== qrs.length) throw ApiError.conflict('One or more selected units are no longer in transit.');

    const byDealer = new Map<string, typeof targets>();
    targets.forEach((product) => {
      if (!byDealer.has(product.holder)) byDealer.set(product.holder, []);
      byDealer.get(product.holder)!.push(product);
    });

    const time = nowStr();
    const ts = nowTs();
    let firstInvoice: Awaited<ReturnType<typeof generateInvoiceForUnits>> = null;
    for (const [dealer, units] of byDealer) {
      const transitions = units.map((product) => {
        const dispatchLog = [...product.log].reverse().find((entry) => entry.event.startsWith('DISPATCHED'));
        const duration = dispatchLog?.ts ? formatDuration(Date.now() - dispatchLog.ts) : 'unknown duration';
        return {
          _id: product._id,
          qrString: product.qrString,
          event: `MARKED DELIVERED by manufacturer (dealer never scanned) — was in transit ${duration}`,
        };
      });
      const updated = await Product.bulkWrite(
        transitions.map(({ _id, qrString, event }) => ({
          updateOne: {
            filter: { _id, qrString, status: 'TRANSIT', holder: dealer },
            update: {
              $set: { status: 'DEALER', dealer },
              $push: { log: { event, who: confirmedBy, time, ts } },
            },
          },
        })),
        { session }
      );
      if (updated.modifiedCount !== units.length) throw ApiError.conflict('Stock changed while confirming delivery. Refresh and try again.');

      const invoice = await generateInvoiceForUnits({
        dealer,
        units: units.map((product) => ({ product: product.product, size: product.size, batchId: product.batchId })),
        note: `Invoice for manufacturer-confirmed delivery (${units.length} unit(s))`,
        session,
      });
      if (invoice) {
        await Product.updateMany(
          { _id: { $in: units.map((product) => product._id) }, status: 'DEALER', holder: dealer },
          { $set: { invoiceId: invoice.invoiceId } },
          { session }
        );
        if (!firstInvoice) firstInvoice = invoice;
      }
    }
    return { targets, firstInvoice };
  });

  res.json({
    success: true,
    data: {
      received: result.targets.map((p) => ({ qr: p.qr, product: p.product, size: p.size })),
      shortage: [],
      invoice: result.firstInvoice ? result.firstInvoice.toJSON() : null,
    },
  });
});


const PRODUCT_STATUSES = ['FACTORY', 'TRANSIT', 'DEALER', 'SOLD', 'RETURNED'];

export const getFullProductLog = asyncHandler(async (req: Request, res: Response) => {
  const params = parsePagination(req.query as Record<string, unknown>);
  const filter: Record<string, unknown> = {};

  // Category filter — whitelisted so only real statuses ever reach the query.
  const status = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
  if (PRODUCT_STATUSES.includes(status)) filter.status = status;

  // Free-text search over QR / batch / product / holder (case-insensitive, contains).
  // The term is regex-escaped and length-capped so user input can't inject a pattern.
  const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 60) : '';
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    filter.$or = [{ qr: rx }, { batchId: rx }, { product: rx }, { holder: rx }];
  }

  const result = await paginate(Product.find(filter), Product.countDocuments(filter), params);
  res.json({ success: true, ...result });
});
