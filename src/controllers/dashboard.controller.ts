import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { Product } from '../models/Product';
import { Batch } from '../models/Batch';
import { RewardBarcode } from '../models/RewardBarcode';
import { RewardClaim } from '../models/RewardClaim';
import { ProductCatalogItem } from '../models/ProductCatalogItem';
import { ApiError } from '../utils/ApiError';

type AnalyticsPeriod = 'today' | 'weekly' | 'monthly' | 'yearly';
type BucketMetric = { dealer: string; product: string; size: string; buckets: number };
type PainterMetric = { painter: string; dealer: string; product: string; size: string; buckets: number };

function analyticsRange(period: AnalyticsPeriod, now = new Date()) {
  const istOffsetMs = 330 * 60_000;
  const istNow = new Date(now.getTime() + istOffsetMs);
  const year = istNow.getUTCFullYear();
  const month = istNow.getUTCMonth();
  const day = istNow.getUTCDate();
  const startDay = period === 'weekly' ? day - 6 : day;
  const start = period === 'yearly'
    ? Date.UTC(year, 0, 1)
    : period === 'monthly'
      ? Date.UTC(year, month, 1)
      : Date.UTC(year, month, startDay);
  return { from: new Date(start - istOffsetMs), to: now };
}

function groupedByProduct(rows: BucketMetric[]) {
  const totals = new Map<string, { product: string; size: string; buckets: number }>();
  for (const row of rows) {
    const key = `${row.product}\u0000${row.size}`;
    const total = totals.get(key) ?? { product: row.product, size: row.size, buckets: 0 };
    total.buckets += row.buckets;
    totals.set(key, total);
  }
  return [...totals.values()].sort((a, b) => a.product.localeCompare(b.product) || a.size.localeCompare(b.size, 'en', { numeric: true }));
}

export const getDashboardStats = asyncHandler(async (_req: Request, res: Response) => {
  const [totalProduced, factory, transit, dealerStock, sold, totalBatches] = await Promise.all([
    Product.countDocuments(),
    Product.countDocuments({ status: 'FACTORY' }),
    Product.countDocuments({ status: 'TRANSIT' }),
    Product.countDocuments({ status: 'DEALER' }),
    Product.countDocuments({ status: 'SOLD' }),
    Batch.countDocuments(),
  ]);
  res.json({ success: true, data: { totalProduced, factory, transit, dealerStock, sold, totalBatches } });
});

export const getManufacturerTracking = asyncHandler(async (_req: Request, res: Response) => {
  const paintProducts = await ProductCatalogItem.distinct('name');
  const paintFilter = { product: { $in: paintProducts } };
  const [
    totalManufactured,
    totalDispatched,
    dealerStockByProduct,
    couponStatuses,
    dealerClaimRows,
    paidRows,
  ] = await Promise.all([
    Product.countDocuments(paintFilter),
    Product.countDocuments({ ...paintFilter, status: { $ne: 'FACTORY' } }),
    Product.aggregate([
      { $match: { ...paintFilter, status: { $in: ['DEALER', 'TRANSIT'] } } },
      {
        $group: {
          _id: { dealer: '$dealer', holder: '$holder', product: '$product', size: '$size' },
          buckets: { $sum: { $cond: [{ $eq: ['$status', 'DEALER'] }, 1, 0] } },
          inTransit: { $sum: { $cond: [{ $eq: ['$status', 'TRANSIT'] }, 1, 0] } },
        },
      },
      { $sort: { '_id.dealer': 1, '_id.product': 1, '_id.size': 1 } },
      {
        $project: {
          _id: 0,
          dealer: { $ifNull: ['$_id.dealer', '$_id.holder'] },
          product: '$_id.product',
          size: '$_id.size',
          buckets: 1,
          inTransit: 1,
        },
      },
    ]),
    RewardBarcode.aggregate<{ _id: string; count: number }>([
      { $match: { bucketId: { $exists: true } } },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
    RewardClaim.aggregate<{
      _id: { dealer: string; status: string };
      count: number;
      totalPaise: number;
    }>([
      { $match: { bucketId: { $exists: true } } },
      { $group: { _id: { dealer: { $ifNull: ['$dealer', 'Unassigned'] }, status: '$status' }, count: { $sum: 1 }, totalPaise: { $sum: '$amountPaise' } } },
      { $sort: { '_id.dealer': 1 } },
    ]),
    RewardClaim.aggregate<{ totalPaise: number }>([
      { $match: { status: 'PAID', bucketId: { $exists: true } } },
      { $group: { _id: null, totalPaise: { $sum: '$amountPaise' } } },
    ]),
  ]);

  const couponCounts = { INACTIVE: 0, ACTIVE: 0, CLAIMED: 0, VOID: 0 };
  couponStatuses.forEach(({ _id, count }) => {
    couponCounts[_id as keyof typeof couponCounts] = count;
  });

  const claimsByDealer = new Map<string, { dealer: string; claims: number; pending: number; failed: number; paid: number; paidPaise: number }>();
  dealerClaimRows.forEach(({ _id, count, totalPaise }) => {
    const row = claimsByDealer.get(_id.dealer) ?? { dealer: _id.dealer, claims: 0, pending: 0, failed: 0, paid: 0, paidPaise: 0 };
    row.claims += count;
    if (_id.status === 'PAID') {
      row.paid += count;
      row.paidPaise += totalPaise;
    } else if (_id.status === 'QUEUED' || _id.status === 'PROCESSING') {
      row.pending += count;
    } else {
      row.failed += count;
    }
    claimsByDealer.set(_id.dealer, row);
  });

  res.json({
    success: true,
    data: {
      totalManufactured,
      totalDispatched,
      dealerStockByProduct,
      coupons: {
        generated: Object.values(couponCounts).reduce((sum, count) => sum + count, 0),
        claimed: couponCounts.CLAIMED,
        pending: couponCounts.INACTIVE + couponCounts.ACTIVE,
      },
      dealerRewardClaims: [...claimsByDealer.values()],
      totalRewardsPaidPaise: paidRows[0]?.totalPaise ?? 0,
    },
  });
});

export const getSalesAnalytics = asyncHandler(async (req: Request, res: Response) => {
  const { period, product } = req.query as unknown as { period: AnalyticsPeriod; product: string };
  const availableProducts = await ProductCatalogItem.distinct('name');
  if (product && !availableProducts.includes(product)) throw ApiError.badRequest('Select a valid paint product.');

  const paintProducts = product ? [product] : availableProducts;
  const { from, to } = analyticsRange(period);
  const fromMs = from.getTime();
  const toMs = to.getTime();

  const [journeyMetrics, painterMetrics] = await Promise.all([
    Product.aggregate<{ purchases: BucketMetric[]; sales: BucketMetric[] }>([
      {
        $match: {
          product: { $in: paintProducts },
          $or: [
            { 'log.ts': { $gte: fromMs, $lt: toMs } },
            { status: 'SOLD', updatedAt: { $gte: from, $lt: to }, 'log.ts': { $exists: false } },
          ],
        },
      },
      { $unwind: '$log' },
      {
        $facet: {
          purchases: [
            {
              $match: {
                'log.ts': { $gte: fromMs, $lt: toMs },
                $or: [{ 'log.event': /^RECEIVED at / }, { 'log.event': /^MARKED DELIVERED by manufacturer/ }],
              },
            },
            {
              $group: {
                _id: { dealer: { $ifNull: ['$dealer', '$log.who'] }, product: '$product', size: '$size' },
                buckets: { $sum: 1 },
              },
            },
          ],
          salesWithTimestamp: [
            { $match: { 'log.event': /^SOLD to /, 'log.ts': { $gte: fromMs, $lt: toMs } } },
            {
              $group: {
                _id: { dealer: { $ifNull: ['$dealer', '$log.who'] }, product: '$product', size: '$size' },
                buckets: { $sum: 1 },
              },
            },
          ],
          legacySales: [
            {
              $match: {
                'log.event': /^SOLD to /,
                'log.ts': { $exists: false },
                status: 'SOLD',
                updatedAt: { $gte: from, $lt: to },
              },
            },
            { $group: { _id: { qr: '$qr', dealer: { $ifNull: ['$dealer', '$log.who'] }, product: '$product', size: '$size' } } },
            {
              $group: {
                _id: { dealer: '$_id.dealer', product: '$_id.product', size: '$_id.size' },
                buckets: { $sum: 1 },
              },
            },
          ],
        },
      },
      {
        $project: {
          purchases: {
            $map: {
              input: '$purchases',
              as: 'row',
              in: { dealer: '$$row._id.dealer', product: '$$row._id.product', size: '$$row._id.size', buckets: '$$row.buckets' },
            },
          },
          sales: {
            $map: {
              input: { $concatArrays: ['$salesWithTimestamp', '$legacySales'] },
              as: 'row',
              in: { dealer: '$$row._id.dealer', product: '$$row._id.product', size: '$$row._id.size', buckets: '$$row.buckets' },
            },
          },
        },
      },
    ]),
    RewardClaim.aggregate<PainterMetric>([
      { $match: { status: 'PAID', bucketId: { $type: 'string' }, paidAt: { $gte: from, $lt: to } } },
      {
        $lookup: {
          from: Product.collection.name,
          localField: 'bucketId',
          foreignField: 'qr',
          as: 'bucket',
        },
      },
      { $unwind: '$bucket' },
      { $match: { 'bucket.product': { $in: paintProducts } } },
      {
        $group: {
          _id: {
            painter: '$painterName',
            dealer: { $ifNull: ['$dealer', 'Unassigned'] },
            product: '$bucket.product',
            size: '$bucket.size',
          },
          buckets: { $sum: 1 },
        },
      },
      {
        $project: {
          _id: 0,
          painter: '$_id.painter',
          dealer: '$_id.dealer',
          product: '$_id.product',
          size: '$_id.size',
          buckets: 1,
        },
      },
      { $sort: { buckets: -1, painter: 1 } },
    ]),
  ]);

  const purchases = journeyMetrics[0]?.purchases ?? [];
  const sales = journeyMetrics[0]?.sales ?? [];
  const dealers = new Set([...purchases, ...sales].map((row) => row.dealer));
  const dealerPerformance = [...dealers].map((dealer) => ({
    dealer,
    purchased: purchases.filter((row) => row.dealer === dealer).reduce((sum, row) => sum + row.buckets, 0),
    sold: sales.filter((row) => row.dealer === dealer).reduce((sum, row) => sum + row.buckets, 0),
  })).sort((a, b) => b.purchased - a.purchased || b.sold - a.sold || a.dealer.localeCompare(b.dealer));

  const painterTotals = new Map<string, { painter: string; dealer: string; buckets: number }>();
  painterMetrics.forEach((row) => {
    const key = `${row.painter}\u0000${row.dealer}`;
    const total = painterTotals.get(key) ?? { painter: row.painter, dealer: row.dealer, buckets: 0 };
    total.buckets += row.buckets;
    painterTotals.set(key, total);
  });

  res.json({
    success: true,
    data: {
      period,
      from: from.toISOString(),
      to: to.toISOString(),
      availableProducts: availableProducts.sort((a, b) => a.localeCompare(b)),
      dealerPurchases: purchases,
      dealerSales: sales,
      painterSales: painterMetrics,
      dealerPerformance,
      productBreakdown: groupedByProduct(purchases).map((row) => ({
        ...row,
        purchased: row.buckets,
        sold: sales.filter((sale) => sale.product === row.product && sale.size === row.size).reduce((sum, sale) => sum + sale.buckets, 0),
        painterSales: painterMetrics.filter((sale) => sale.product === row.product && sale.size === row.size).reduce((sum, sale) => sum + sale.buckets, 0),
      })).concat(
        groupedByProduct(sales.filter((sale) => !purchases.some((purchase) => purchase.product === sale.product && purchase.size === sale.size)))
          .map((row) => ({
            ...row,
            purchased: 0,
            sold: row.buckets,
            painterSales: painterMetrics.filter((sale) => sale.product === row.product && sale.size === row.size).reduce((sum, sale) => sum + sale.buckets, 0),
          }))
      ),
      topDealers: dealerPerformance.slice().sort((a, b) => b.purchased - a.purchased || a.dealer.localeCompare(b.dealer)).slice(0, 10),
      topPainters: [...painterTotals.values()].sort((a, b) => b.buckets - a.buckets || a.painter.localeCompare(b.painter)).slice(0, 10),
    },
  });
});
