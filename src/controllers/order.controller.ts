import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { Order, type IOrderItem } from '../models/Order';
import { LedgerEntry } from '../models/LedgerEntry';
import { nextSeq } from '../models/Counter';
import { nextOrderId, nextInvoiceId } from '../utils/ids';
import { parsePagination, paginate } from '../utils/pagination';
import { GST_RATE, nowStr } from '../services/invoice.service';
import { runInTransaction } from '../utils/txn';

export const listOrders = asyncHandler(async (req: Request, res: Response) => {
  const params = parsePagination(req.query as Record<string, unknown>);
  const filter: Record<string, unknown> = {};
  if (req.query.dealer) filter.dealer = req.query.dealer;
  if (req.query.status) filter.status = req.query.status;
  const result = await paginate(Order.find(filter), Order.countDocuments(filter), params);
  res.json({ success: true, ...result });
});

function computeOrderTotals(items: IOrderItem[]) {
  const priced = items.filter((it) => it.mrp !== undefined && it.mrp !== null && Number(it.mrp) > 0);
  if (priced.length === 0) return { subtotal: null, gst: null, total: null };
  const subtotal = priced.reduce((s, it) => s + Number(it.mrp) * Number(it.qty), 0);
  const gst = Math.round(subtotal * GST_RATE * 100) / 100;
  const total = Math.round((subtotal + gst) * 100) / 100;
  return { subtotal, gst, total };
}

export const placeOrder = asyncHandler(async (req: Request, res: Response) => {
  const { dealer, items, bookedBy } = req.body;
  const orderSeq = await nextSeq('order');
  const { subtotal, gst, total } = computeOrderTotals(items);

  const order = await Order.create({
    id: nextOrderId(orderSeq),
    dealer,
    items: items.map((it: IOrderItem) => ({
      product: it.product,
      size: it.size,
      qty: Number(it.qty),
      mrp: it.mrp !== undefined && it.mrp !== null ? Number(it.mrp) : null,
    })),
    subtotal,
    gst,
    total,
    status: 'PENDING',
    bookedBy: bookedBy || null,
    invoiceId: null,
    date: nowStr(),
  });

  res.status(201).json({ success: true, data: order.toJSON() });
});

export const decideOrder = asyncHandler(async (req: Request, res: Response) => {
  const { decision } = req.body;
  const order = await runInTransaction(async (session) => {
    const pendingOrder = await Order.findOne({ id: req.params.orderId, status: 'PENDING' }).session(session ?? null);
    if (!pendingOrder) {
      const exists = await Order.exists({ id: req.params.orderId }).session(session ?? null);
      if (!exists) throw ApiError.notFound('Order not found.');
      throw ApiError.conflict('This order has already been processed.');
    }

    const status = decision === 'approve' ? 'DISPATCHED' : 'REJECTED';
    const invoiceTotal = decision === 'approve' ? pendingOrder.total : null;
    let invoiceId: string | null = null;
    if (invoiceTotal !== null && invoiceTotal > 0) {
      invoiceId = nextInvoiceId(await nextSeq('invoice', 1, session));
    }

    const updated = await Order.findOneAndUpdate(
      { id: pendingOrder.id, status: 'PENDING' },
      { $set: { status, invoiceId } },
      { returnDocument: 'after', runValidators: true, session }
    );
    if (!updated) throw ApiError.conflict('This order has already been processed.');

    if (invoiceId && invoiceTotal !== null) {
      await LedgerEntry.create(
        [{
          dealer: pendingOrder.dealer,
          type: 'CHARGE',
          amount: invoiceTotal,
          note: `Invoice for order ${pendingOrder.id}`,
          subtotal: pendingOrder.subtotal,
          gst: pendingOrder.gst,
          gstRate: GST_RATE,
          items: pendingOrder.items.map((it) => ({ product: it.product, size: it.size, mrp: it.mrp ?? 0, qty: it.qty })),
          invoiceId,
          orderId: pendingOrder.id,
          date: nowStr(),
        }],
        session ? { session } : {}
      );
    }

    return updated;
  });
  res.json({ success: true, data: order.toJSON() });
});
