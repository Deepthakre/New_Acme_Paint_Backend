import crypto from 'crypto';
import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../src/config/db';
import { createApp } from '../src/app';
import { gateway, GatewayRejectedError, GatewayUnknownError } from '../src/services/payoutGateway.service';
import { upsertRate, generateBarcodes, activateBarcode, checkCode, claimReward, voidBarcode, listClaimsForMobile } from '../src/services/reward.service';
import { retryFailedClaim, adminRetryClaim, dispatchPayout } from '../src/services/rewardPayout.service';
import { RewardClaim } from '../src/models/RewardClaim';
import { RewardBarcode } from '../src/models/RewardBarcode';
import { Batch } from '../src/models/Batch';
import { Product } from '../src/models/Product';
import { ProductCatalogItem } from '../src/models/ProductCatalogItem';
import { User, hashPassword } from '../src/models/User';
import { Painter } from '../src/models/Painter';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { signPainterToken } from '../src/utils/painterToken';
import { nextBatchId, nextProductId, signPayload } from '../src/utils/ids';
import { nextSeq } from '../src/models/Counter';
import { generateBarcodesForBatch } from '../src/services/reward.service';

let fails = 0;
const ok = (name: string, cond: boolean, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!cond) fails++; };
const rejects = async (p: Promise<unknown>) => { try { await p; return null; } catch (e: any) { return e; } };
const base = (mobile: string, code: string, extra: object = {}) => ({ mobile, rawCode: code, name: 'Ramesh Painter', city: 'Nagpur', upiId: 'ramesh@oksbi', ip: '1.1.1.1', deviceId: null, ...extra });

async function main() {
  await connectDb();

  await Promise.all([Product, RewardClaim, RewardBarcode, Painter].map((m) => m.createIndexes()));
  const [productIndexes, barcodeIndexes, claimIndexes] = await Promise.all([
    Product.collection.indexes(),
    RewardBarcode.collection.indexes(),
    RewardClaim.collection.indexes(),
  ]);
  ok(
    'Bucket ID and coupon/claim uniqueness indexes exist',
    productIndexes.some((index) => index.key.qr === 1 && index.unique) &&
      barcodeIndexes.some((index) => index.key.bucketId === 1 && index.unique && index.sparse) &&
      claimIndexes.some((index) => index.key.bucketId === 1 && index.unique && index.sparse) &&
      claimIndexes.some((index) => index.key.barcodeId === 1 && index.unique)
  );
  const real = { cf: gateway.createFundAccount, cp: gateway.createPayout };
  const poolStamp = Date.now();
  for (const [size, count] of [['20L', 14], ['4L', 2], ['10L', 3]] as const) {
    const productName = `Reward bucket pool ${size} ${poolStamp}`;
    const batchId = nextBatchId(await nextSeq('batch'));
    await ProductCatalogItem.create({
      itemCode: `POOL-${size}-${poolStamp}`,
      name: productName,
      unit: 'L',
      sizes: [size],
      usp: 'Integration test pool',
      manufacturedBy: 'Test',
      address: 'Test',
      email: 'test@example.com',
      website: 'example.com',
      helpline: '0000000000',
    });
    await Batch.create({
      id: batchId,
      product: productName,
      size,
      unit: 'L',
      qty: count,
      qrMode: 'single',
      unitsPerCarton: null,
      range: `pool-${size}`,
      date: new Date().toISOString(),
      manufacturingDate: new Date().toISOString().slice(0, 10),
      batchNo: '',
      uspCode: '',
      mrp: 100,
      cartonRefs: [],
    });
    const products = [];
    for (let index = 0; index < count; index++) {
      const qr = nextProductId(await nextSeq('product'));
      products.push({
        qr,
        qrString: signPayload(qr).qrString,
        batchId,
        product: productName,
        size,
        status: 'DEALER' as const,
        active: true,
        holder: 'Test Dealer',
        dealer: 'Test Dealer',
        cartonId: null,
        log: [],
      });
    }
    await Product.insertMany(products);
  }

  // ---------- rates + generation
  ok('cannot generate without a rate', !!(await rejects(generateBarcodes({ size: '20L', count: 1, label: '', adminId: 'a' }))));
  await upsertRate({ size: '20 l', amountPaise: 5000, active: true }, 'admin');
  await upsertRate({ size: '4L', amountPaise: 1500, active: true }, 'admin');
  ok('rate above max rejected', !!(await rejects(upsertRate({ size: '1L', amountPaise: 99999999, active: true }, 'admin'))));
  const run = await generateBarcodes({ size: '20L', count: 12, label: 'test run', adminId: 'admin' });
  const run4 = await generateBarcodes({ size: '4l', count: 2, label: '', adminId: 'admin' });
  ok('12 linked codes + serials', run.codes.length === 12 && run.codes[0].serial === 'RB-000001' && run.codes[11].serial === 'RB-000012' && run.codes.every((code) => Boolean(code.bucketId)));
  ok('each generated coupon maps to a different bucket', new Set(run.codes.map((code) => code.bucketId)).size === run.codes.length);
  ok('serials continue across runs', run4.codes[0].serial === 'RB-000013');
  ok('only hashes stored (no plain code in DB)', (await RewardBarcode.find({}).lean()).every((b: any) => !JSON.stringify(b).includes(run.codes[0].code)));
  ok('new stickers are inactive', (await RewardBarcode.find({ serial: { $in: [...run.codes, ...run4.codes].map((c) => c.serial) } }).lean()).every((b: any) => b.status === 'INACTIVE'));
  const [c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12] = run.codes.map((c) => c.code);

  // ---------- one coupon per manufactured bucket
  const unique = Date.now();
  const productName = `Reward test paint ${unique}`;
  const bucketId = nextProductId(await nextSeq('product'));
  const batchId = nextBatchId(await nextSeq('batch'));
  const signedBucket = signPayload(bucketId);
  await ProductCatalogItem.create({
    itemCode: `RWD-${unique}`,
    name: productName,
    unit: 'L',
    sizes: ['20L'],
    usp: 'Test',
    manufacturedBy: 'Test',
    address: 'Test',
    email: 'test@example.com',
    website: 'example.com',
    helpline: '0000000000',
  });
  await Batch.create({
    id: batchId,
    product: productName,
    size: '20L',
    unit: 'L',
    qty: 1,
    qrMode: 'single',
    unitsPerCarton: null,
    range: bucketId,
    date: new Date().toISOString(),
    manufacturingDate: new Date().toISOString().slice(0, 10),
    batchNo: '',
    uspCode: '',
    mrp: 100,
    cartonRefs: [],
  });
  await Product.create({
    qr: bucketId,
    qrString: signedBucket.qrString,
    batchId,
    product: productName,
    size: '20L',
    status: 'SOLD',
    active: true,
    holder: 'Test Customer',
    dealer: 'Test Dealer',
    cartonId: null,
    log: [],
  });
  const linkedRun = await generateBarcodesForBatch({ batchId, count: 10, label: '', adminId: 'admin' });
  ok('batch creates one coupon linked to its Bucket ID', linkedRun.generated === 1 && linkedRun.remaining === 0 && linkedRun.codes[0]?.bucketId === bucketId);
  const repeatedRun = await generateBarcodesForBatch({ batchId, count: 10, label: '', adminId: 'admin' });
  ok('a bucket cannot receive a second coupon', repeatedRun.generated === 0 && (await RewardBarcode.countDocuments({ bucketId })) === 1);
  const raceBucketId = nextProductId(await nextSeq('product'));
  const raceBatchId = nextBatchId(await nextSeq('batch'));
  const raceQr = signPayload(raceBucketId);
  await Batch.create({
    id: raceBatchId,
    product: productName,
    size: '20L',
    unit: 'L',
    qty: 1,
    qrMode: 'single',
    unitsPerCarton: null,
    range: raceBucketId,
    date: new Date().toISOString(),
    manufacturingDate: new Date().toISOString().slice(0, 10),
    batchNo: '',
    uspCode: '',
    mrp: 100,
    cartonRefs: [],
  });
  await Product.create({
    qr: raceBucketId,
    qrString: raceQr.qrString,
    batchId: raceBatchId,
    product: productName,
    size: '20L',
    status: 'FACTORY',
    active: false,
    holder: 'Factory',
    cartonId: null,
    log: [],
  });
  const concurrentRuns = await Promise.all([
    generateBarcodesForBatch({ batchId: raceBatchId, count: 10, label: '', adminId: 'admin' }),
    generateBarcodesForBatch({ batchId: raceBatchId, count: 10, label: '', adminId: 'admin' }),
  ]);
  ok('concurrent generation still links only one coupon to a bucket', concurrentRuns.reduce((count, runResult) => count + runResult.generated, 0) === 1 && (await RewardBarcode.countDocuments({ bucketId: raceBucketId })) === 1);
  await activateBarcode(linkedRun.codes[0].code, 'admin');
  const linkedInfo = await checkCode(linkedRun.codes[0].code);
  ok('coupon check identifies its bucket and dealer', linkedInfo.bucketId === bucketId && linkedInfo.dealer === 'Test Dealer');
  const linkedClaim = await claimReward(base('9444444444', linkedRun.codes[0].code));
  const linkedClaimRecord = await RewardClaim.findOne({ id: linkedClaim.claimId }).lean();
  ok('claim records Bucket ID and dealer', linkedClaimRecord?.bucketId === bucketId && linkedClaimRecord?.dealer === 'Test Dealer');
  ok('linked coupon cannot be claimed twice', (await rejects(claimReward(base('9333333333', linkedRun.codes[0].code))))?.statusCode === 409);

  // ---------- admin activation -> painter claim (mock gateway = instant success)
  ok('inactive sticker cannot be checked by painter', (await rejects(checkCode(c1)))?.statusCode === 409);
  ok('inactive sticker cannot be claimed by painter', (await rejects(claimReward(base('9876543210', c1))))?.statusCode === 409);
  const activated = await activateBarcode(c1, 'admin');
  ok('admin activation makes sticker active', !activated.alreadyActive && (await RewardBarcode.findOne({ serial: activated.serial }).lean())?.status === 'ACTIVE');
  ok('activating an active sticker is idempotent', (await activateBarcode(c1, 'admin')).alreadyActive);
  await Promise.all([...run.codes.slice(1), ...run4.codes].map((c) => activateBarcode(c.code, 'admin')));

  const chk = await checkCode(c1);
  ok('check shows size + amount', chk.size === '20L' && chk.amountPaise === 5000);
  const immediatePaidBucketId = run.codes[0].bucketId!;
  const soldBeforeImmediatePayout = await Product.countDocuments({ status: 'SOLD' });
  const beforeImmediatePayoutBucket = await Product.findOne({ qr: immediatePaidBucketId }).lean();
  ok('reward payout test bucket starts in dealer stock', beforeImmediatePayoutBucket?.status === 'DEALER');
  const r1 = await claimReward(base('9876543210', c1));
  ok('claim -> PAID automatically', r1.status === 'PAID' && r1.amountPaise === 5000, r1.message);
  const doc1: any = await RewardClaim.findOne({ id: r1.claimId }).lean();
  ok('claim stored w/ painter details + utr', doc1.painterName === 'Ramesh Painter' && doc1.city === 'Nagpur' && doc1.upiId === 'ramesh@oksbi' && !!doc1.utr && doc1.payoutSeq === 1);
  const immediatelyPaidBucket = await Product.findOne({ qr: immediatePaidBucketId }).lean();
  ok('only confirmed payout marks the bucket sold and keeps dealer attribution', immediatelyPaidBucket?.status === 'SOLD' && immediatelyPaidBucket.dealer === doc1.dealer && immediatelyPaidBucket.holder === doc1.painterName && await Product.countDocuments({ status: 'SOLD' }) === soldBeforeImmediatePayout + 1);
  ok('paid bucket records one reward-sale journey event', immediatelyPaidBucket?.log.filter((entry) => entry.event.includes('(reward paid)')).length === 1);
  const b1: any = await RewardBarcode.findOne({ serial: 'RB-000001' }).lean();
  ok('barcode flipped to CLAIMED', b1.status === 'CLAIMED' && b1.claimedByMobile === '9876543210');
  ok('painter auto-created', !!(await Painter.findOne({ mobile: '9876543210' })));

  const second = await rejects(claimReward(base('9123456780', c1)));
  ok('same sticker twice -> 409', second?.statusCode === 409, second?.message);
  const bad = await rejects(claimReward(base('9876543210', 'ABCDEFGHJKMNPQ')));
  ok('garbage code -> 400', bad?.statusCode === 400);
  const amt4 = await claimReward(base('9876543210', run4.codes[0].code));
  ok('amount depends on size (4L = Rs 15)', amt4.amountPaise === 1500 && amt4.size === '4L');

  // ---------- race: same sticker, 8 phones at the same instant
  const racers = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => claimReward(base(`90000000${10 + i}`, c2))));
  const won = racers.filter((r) => r.status === 'fulfilled').length;
  ok('RACE: exactly ONE of 8 simultaneous claims wins', won === 1, `won=${won}`);
  ok('RACE: exactly one claim row for that sticker', (await RewardClaim.countDocuments({ barcodeSerial: 'RB-000002' })) === 1);

  // ---------- void
  await voidBarcode('RB-000003', 'lost sheet', 'admin');
  const v = await rejects(claimReward(base('9876543210', c3)));
  ok('voided sticker cannot be claimed', v?.statusCode === 400, v?.message);
  ok('claimed sticker cannot be voided', (await rejects(voidBarcode('RB-000001', 'x', 'admin')))?.statusCode === 409);

  // ---------- gateway says NO (wrong UPI) -> FAILED -> painter fixes UPI -> PAID
  gateway.createFundAccount = async () => { throw new GatewayRejectedError('Invalid VPA'); };
  const f = await claimReward(base('9876543211', c4, { upiId: 'wrong@upi' }));
  ok('gateway rejection -> FAILED w/ reason', f.status === 'FAILED' && /Invalid VPA/.test(f.message), f.message);
  ok('failed payout leaves its bucket unsold', (await Product.findOne({ qr: run.codes[3].bucketId }).lean())?.status === 'DEALER');
  ok('failed claim keeps sticker CLAIMED (no re-use)', (await rejects(claimReward(base('9111111111', c4))))?.statusCode === 409);
  gateway.createFundAccount = real.cf;
  const other = await rejects(retryFailedClaim({ claimId: f.claimId, mobile: '9000000099', upiId: 'x@upi', ip: null }));
  ok('another mobile cannot retry my claim', other?.statusCode === 404);
  const fixed = await retryFailedClaim({ claimId: f.claimId, mobile: '9876543211', upiId: 'right@upi', ip: null });
  ok('painter retry with fixed UPI -> PAID, payoutSeq 2', fixed.status === 'PAID' && fixed.payoutSeq === 2 && fixed.upiId === 'right@upi');
  ok('painter UPI updated', (await Painter.findOne({ mobile: '9876543211' }).lean())?.upiId === 'right@upi');
  const retriedPayoutBucket = await Product.findOne({ qr: run.codes[3].bucketId }).lean();
  ok('bucket is sold only after retry payout succeeds', retriedPayoutBucket?.status === 'SOLD' && retriedPayoutBucket.log.filter((entry) => entry.event.includes('(reward paid)')).length === 1);
  ok('paid claim cannot be retried', (await rejects(retryFailedClaim({ claimId: f.claimId, mobile: '9876543211', upiId: 'z@upi', ip: null })))?.statusCode === 409);

  // ---------- gateway UNKNOWN (timeout) -> stays QUEUED, never lost, same idempotency key on retry
  const refs: string[] = [];
  gateway.createPayout = async (i) => { refs.push(i.referenceId); throw new GatewayUnknownError('timeout'); };
  const u = await claimReward(base('9876543212', c5));
  ok('timeout -> stays QUEUED (not failed, not lost)', u.status === 'QUEUED');
  const uDoc: any = await RewardClaim.findOne({ id: u.claimId }).lean();
  ok('retry scheduled with back-off', uDoc.attempts === 1 && uDoc.nextAttemptAt > new Date());
  gateway.createPayout = async (i) => { refs.push(i.referenceId); return { id: 'mock_p', result: 'PAID', utr: 'UTR1', failureReason: null }; };
  const u2 = await adminRetryClaim(u.claimId, 'admin');
  ok('admin retry completes it -> PAID', u2.status === 'PAID');
  ok('SAME idempotency key on both attempts (cannot double pay)', refs.length === 2 && refs[0] === refs[1] && refs[0] === `${u.claimId}-1`, refs.join(' | '));

  // ---------- PROCESSING -> webhook
  gateway.createPayout = async () => ({ id: 'pout_abc', result: 'PROCESSING', utr: null, failureReason: null });
  const p = await claimReward(base('9876543213', c6));
  ok('gateway "processing" -> PROCESSING', p.status === 'PROCESSING');
  const webhookBucketId = run.codes[5].bucketId!;
  ok('processing payout does not mark its bucket sold', (await Product.findOne({ qr: webhookBucketId }).lean())?.status === 'DEALER');
  gateway.createPayout = real.cp;

  const server = createApp().listen(0);
  const url = `http://127.0.0.1:${(server.address() as any).port}/api`;
  const hook = async (event: string, entity: object) => {
    const body = JSON.stringify({ event, payload: { payout: { entity } } });
    const sig = crypto.createHmac('sha256', 'whsec_test').update(body).digest('hex');
    const r = await fetch(url + '/webhooks/payout', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body });
    return r.status;
  };
  const forgedHook = await fetch(url + '/webhooks/payout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': 'invalid' },
    body: JSON.stringify({ event: 'payout.processed', payload: { payout: { entity: { id: 'fake' } } } }),
  });
  ok('webhook rejects requests without a valid Razorpay signature', forgedHook.status === 401);
  ok('webhook processed -> 200', (await hook('payout.processed', { id: 'pout_abc', reference_id: `${p.claimId}-1`, status: 'processed', utr: 'UTRXYZ' })) === 200);
  let pd: any = await RewardClaim.findOne({ id: p.claimId }).lean();
  ok('claim now PAID with UTR from webhook', pd.status === 'PAID' && pd.utr === 'UTRXYZ');
  const webhookPaidBucket = await Product.findOne({ qr: webhookBucketId }).lean();
  ok('successful payout webhook marks bucket sold and preserves dealer', webhookPaidBucket?.status === 'SOLD' && webhookPaidBucket.dealer === pd.dealer && webhookPaidBucket.holder === pd.painterName);
  ok('webhook payout adds a single reward-sale journey event', webhookPaidBucket?.log.filter((entry) => entry.event.includes('(reward paid)')).length === 1);
  const paidAt = pd.paidAt.getTime();
  await Promise.all([
    hook('payout.processed', { id: 'pout_abc', reference_id: `${p.claimId}-1`, status: 'processed', utr: 'UTRXYZ' }),
    hook('payout.processed', { id: 'pout_abc', reference_id: `${p.claimId}-1`, status: 'processed', utr: 'UTRXYZ' }),
  ]);
  pd = await RewardClaim.findOne({ id: p.claimId }).lean();
  ok('replayed webhook changes nothing', pd.paidAt.getTime() === paidAt);
  const replayedWebhookBucket = await Product.findOne({ qr: webhookBucketId }).lean();
  ok('replayed payout webhook does not duplicate the sold event', replayedWebhookBucket?.log.filter((entry) => entry.event.includes('(reward paid)')).length === 1);
  await hook('payout.failed', { id: 'pout_abc', reference_id: `${p.claimId}-1`, status: 'failed', failure_reason: 'late failure event' });
  pd = await RewardClaim.findOne({ id: p.claimId }).lean();
  ok('late failed webhook cannot reverse an already-paid payout', pd.status === 'PAID');
  await hook('payout.failed', { id: 'old', reference_id: `${p.claimId}-7`, status: 'failed', failure_reason: 'stale' });
  pd = await RewardClaim.findOne({ id: p.claimId }).lean();
  ok('webhook for a different attempt number is ignored', pd.status === 'PAID');
  await hook('payout.reversed', { id: 'pout_abc', reference_id: `${p.claimId}-1`, status: 'reversed', failure_reason: 'Bank reversed' });
  pd = await RewardClaim.findOne({ id: p.claimId }).lean();
  ok('reversal after paid -> FAILED (retryable)', pd.status === 'FAILED' && /reversed/i.test(pd.failureReason));

  // ---------- cancelled payout (only a queued payout can be cancelled)
  const realCp = gateway.createPayout;
  gateway.createPayout = async () => ({ id: 'pout_q', result: 'PROCESSING', utr: null, failureReason: null });
  const extraCancel = await generateBarcodes({ size: '20L', count: 1, label: 'cancel', adminId: 'admin' });
  await activateBarcode(extraCancel.codes[0].code, 'admin');
  const q = await claimReward(base('9876543214', extraCancel.codes[0].code));
  await hook('payout.updated', { id: 'pout_q', reference_id: `${q.claimId}-1`, status: 'cancelled' });
  ok('cancelled payout -> FAILED (retryable)', (await RewardClaim.findOne({ id: q.claimId }).lean())?.status === 'FAILED');
  gateway.createPayout = realCp;

  // ---------- test mode and live mode never share ids or money
  const realScope = gateway.scope;
  const saved = await Painter.findOne({ mobile: '9876543214' }).lean();
  gateway.scope = 'razorpay:test';
  await retryFailedClaim({ claimId: q.claimId, mobile: '9876543214', upiId: 'ramesh@oksbi', ip: null });
  const switched = await Painter.findOne({ mobile: '9876543214' }).lean();
  ok('mode switch creates a new contact + fund account', switched?.gatewayContactId !== saved?.gatewayContactId && switched?.fundAccountId !== saved?.fundAccountId && switched?.gatewayScope === 'razorpay:test');
  await RewardClaim.updateOne({ id: q.claimId }, { $set: { status: 'QUEUED', provider: 'razorpay:test', nextAttemptAt: null } });
  gateway.scope = 'razorpay:live';
  const blocked = await dispatchPayout(q.claimId);
  ok('test claim is never paid in live mode', blocked?.status === 'FAILED' && /test mode/.test(blocked.failureReason ?? ''));
  gateway.scope = realScope;

  // ---------- daily cap (env cap = 6; this mobile already has several today)
  const capMobile = '9555555555';
  const capCodes = [c7, c8, c9, c10, c11, c12];
  const res: string[] = [];
  for (const code of capCodes) { const e = await rejects(claimReward(base(capMobile, code))); res.push(e ? String(e.statusCode) : 'ok'); }
  ok('daily cap: 6 allowed then blocked', res.filter((x) => x === 'ok').length === 6, res.join(','));
  const extra = await generateBarcodes({ size: '20L', count: 1, label: 'cap', adminId: 'admin' });
  await activateBarcode(extra.codes[0].code, 'admin');
  ok('7th claim same day -> 429', (await rejects(claimReward(base(capMobile, extra.codes[0].code))))?.statusCode === 429);

  // ---------- blocked painter
  await Painter.updateOne({ mobile: '9876543210' }, { $set: { status: 'BLOCKED' } });
  ok('blocked painter cannot claim', (await rejects(claimReward(base('9876543210', extra.codes[0].code))))?.statusCode === 403);

  // ---------- history
  const hist = await listClaimsForMobile('9876543210', 1, 20);
  ok('history lists my claims + total paid', hist.data.length === 2 && hist.totalPaidPaise === 6500, `n=${hist.data.length} paid=${hist.totalPaidPaise}`);

  // ---------- admin HTTP end-to-end
  const login = await fetch(url + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Admin@123', role: 'admin' }) });
  const tok = (await login.json() as any).data?.accessToken;
  ok('admin login works', !!tok);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` };
  const j = async (path: string, init: RequestInit = {}) => { const r = await fetch(url + path, { ...init, headers: H }); return { s: r.status, b: (await r.json()) as any }; };
  const rate = await j('/admin/rewards/rates', { method: 'PUT', body: JSON.stringify({ size: '10l', amountRupees: 25.5 }) });
  ok('PUT rate (₹25.50 -> 2550 paise)', rate.s === 200 && rate.b.data.amountPaise === 2550 && rate.b.data.size === '10L');
  const gen = await j('/admin/rewards/barcodes/generate', { method: 'POST', body: JSON.stringify({ size: '10L', count: 3, label: 'http run' }) });
  ok('generate over HTTP returns codes once', gen.s === 201 && gen.b.data.codes.length === 3);
  const pendingHttp = await j('/admin/rewards/barcodes/activate', { method: 'POST', body: JSON.stringify({ code: gen.b.data.codes[0].code }) });
  ok('admin activation over HTTP', pendingHttp.s === 200 && pendingHttp.b.data.serial === gen.b.data.codes[0].serial && !pendingHttp.b.data.alreadyActive);
  const repeatHttp = await j('/admin/rewards/barcodes/activate', { method: 'POST', body: JSON.stringify({ code: gen.b.data.codes[0].code }) });
  ok('HTTP activation is idempotent', repeatHttp.s === 200 && repeatHttp.b.data.alreadyActive);
  const sum = await j('/admin/rewards/barcodes/summary');
  ok('summary groups inactive and active stickers by run', sum.s === 200 && sum.b.data.some((r: any) => r.batchLabel === 'http run' && r.total === 3 && r.INACTIVE === 2 && r.ACTIVE === 1));
  const cl = await j('/admin/rewards/claims?status=PAID&limit=5');
  ok('claims list + pagination', cl.s === 200 && cl.b.data.length > 0 && cl.b.pagination.totalItems >= 6, `items=${cl.b.pagination?.totalItems}`);
  const srch = await j('/admin/rewards/claims?search=ramesh');
  ok('claims search by name', srch.s === 200 && srch.b.data.length > 0);
  const st = await j('/admin/rewards/stats');
  ok('stats', st.s === 200 && st.b.data.paid.count > 0 && st.b.data.stickers.ACTIVE >= 3 && st.b.data.provider === 'mock', JSON.stringify(st.b.data?.paid));
  const dashboardStats = await j('/dashboard/stats');
  ok('dashboard Sold count matches the current SOLD bucket records', dashboardStats.s === 200 && dashboardStats.b.data.sold === await Product.countDocuments({ status: 'SOLD' }));
  const mappingHistory = await j(`/admin/rewards/barcodes?search=${bucketId}`);
  ok('admin coupon history exposes the Bucket ID mapping', mappingHistory.s === 200 && mappingHistory.b.data.some((row: any) => row.bucketId === bucketId));
  const tracking = await j('/dashboard/manufacturer-tracking');
  ok('manufacturer dashboard combines buckets, coupons, dealer claims and payouts', tracking.s === 200 && tracking.b.data.totalManufactured >= 1 && tracking.b.data.coupons.claimed >= 1 && tracking.b.data.dealerRewardClaims.some((r: any) => r.dealer === 'Test Dealer'));
  const replacement = await j(`/manufacturing/buckets/${bucketId}/replace-qr`, { method: 'POST', body: JSON.stringify({ reason: 'Damaged during test' }) });
  ok('QR replacement keeps the Bucket ID, rotates the signature, and records history', replacement.s === 200 && replacement.b.data.qr === bucketId && replacement.b.data.qrVersion === 1 && replacement.b.data.qrString !== signedBucket.qrString && replacement.b.data.log.some((l: any) => l.event.includes('QR STICKER REPLACED')));
  const staleActivation = await j('/warehouse/products/activate', { method: 'POST', body: JSON.stringify({ qr: signedBucket.qrString }) });
  const staleVerification = await j(`/verify?qr=${encodeURIComponent(signedBucket.qrString)}`);
  ok('replaced QR token is rejected by activation and public verification', staleActivation.s === 409 && staleVerification.b.data.reason === 'replaced_qr');
  const bareIdVerification = await j(`/verify?qr=${encodeURIComponent(bucketId)}`);
  ok('replacement requires the current signed QR rather than a bare Bucket ID', bareIdVerification.b.data.reason === 'replaced_qr');
  const currentVerification = await j(`/verify?qr=${encodeURIComponent(replacement.b.data.qrString)}`);
  ok('replacement QR verifies without exposing internal stock or customer history', currentVerification.s === 200 && currentVerification.b.data.found && currentVerification.b.data.product.qr === bucketId && !('log' in currentVerification.b.data.product) && !('dealer' in currentVerification.b.data.product) && !('holder' in currentVerification.b.data.product));
  const dealerUsername = `reward-test-${Date.now()}`;
  await User.create({
    username: dealerUsername,
    passwordHash: await hashPassword('RewardTest@123'),
    role: 'dealer',
    name: 'Reward Test Dealer',
    businessName: 'Test Dealer',
  });
  const manufacturedBatch = await j('/manufacturing/batches', {
    method: 'POST',
    body: JSON.stringify({
      product: productName,
      size: '20L',
      qty: 3,
      qrMode: 'single',
      manufacturingDate: new Date().toISOString().slice(0, 10),
      mrp: 100,
      batchNo: 'API-WORKFLOW',
      uspCode: '',
    }),
  });
  const dispatchBatchId = manufacturedBatch.b.data.id as string;
  const manufacturedBuckets = await Product.find({ batchId: dispatchBatchId }).sort({ qr: 1 }).lean();
  const manufacturedBucket = manufacturedBuckets[0];
  const dispatchBucketId = manufacturedBucket?.qr as string;
  const dispatchBucketQr = { qrString: manufacturedBucket?.qrString as string };
  const confirmationBuckets = manufacturedBuckets.slice(1);
  ok('manufacturing API persists unique inactive bucket QRs', manufacturedBatch.s === 201 && manufacturedBuckets.length === 3 && manufacturedBuckets.every((bucket) => bucket.status === 'FACTORY' && !bucket.active) && Boolean(dispatchBucketId && dispatchBucketQr.qrString));
  const activationOnce = await j('/warehouse/products/activate', { method: 'POST', body: JSON.stringify({ qr: dispatchBucketQr.qrString }) });
  const dispatchReplacement = await j(`/manufacturing/buckets/${dispatchBucketId}/replace-qr`, { method: 'POST', body: JSON.stringify({ reason: 'Damaged before dispatch' }) });
  const dispatchCurrentQr = dispatchReplacement.b.data.qrString as string;
  const staleDispatch = await j('/warehouse/dispatch/confirm-scan', { method: 'POST', body: JSON.stringify({ qrs: [dispatchBucketQr.qrString], dealer: 'Test Dealer' }) });
  const activationAgain = await j('/warehouse/products/activate', { method: 'POST', body: JSON.stringify({ qr: dispatchCurrentQr }) });
  const activationRecord = await Product.findOne({ qr: dispatchBucketId }).lean();
  ok('QR activation is idempotent and records only one event', activationOnce.s === 200 && activationAgain.b.data.alreadyActive === 1 && activationRecord?.log.filter((entry) => entry.event.includes('ACTIVATED')).length === 1);
  ok('replaced sticker cannot be dispatched', staleDispatch.s === 409);
  const duplicateDispatch = await j('/warehouse/dispatch/confirm-scan', { method: 'POST', body: JSON.stringify({ qrs: [dispatchCurrentQr, dispatchCurrentQr], dealer: 'Test Dealer' }) });
  ok('duplicate Bucket IDs in a dispatch request are rejected', duplicateDispatch.s === 400);
  const dispatchedBucket = await j('/warehouse/dispatch/confirm-scan', { method: 'POST', body: JSON.stringify({ qrs: [dispatchCurrentQr], dealer: 'Test Dealer' }) });
  const duplicateDispatchAgain = await j('/warehouse/dispatch/confirm-scan', { method: 'POST', body: JSON.stringify({ qrs: [dispatchCurrentQr], dealer: 'Test Dealer' }) });
  const dispatchedRecord = await Product.findOne({ qr: dispatchBucketId }).lean();
  ok('dispatch assigns the dealer once and rejects a second dispatch', dispatchedBucket.s === 200 && duplicateDispatchAgain.s === 409 && dispatchedRecord?.dealer === 'Test Dealer');
  const dealerLogin = await fetch(url + '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: dealerUsername, password: 'RewardTest@123', role: 'dealer' }),
  });
  const dealerToken = (await dealerLogin.json() as any).data?.accessToken;
  const DH = { 'Content-Type': 'application/json', Authorization: `Bearer ${dealerToken}` };
  const dj = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(url + path, { ...init, headers: DH });
    return { s: response.status, b: (await response.json()) as any };
  };
  ok('dealer login works for the stock workflow', Boolean(dealerToken));
  const warehouseUsername = `warehouse-reward-test-${Date.now()}`;
  await User.create({
    username: warehouseUsername,
    passwordHash: await hashPassword('WarehouseRewardTest@123'),
    role: 'warehouse',
    name: 'Test Manufacturer Warehouse',
  });
  const warehouseLogin = await fetch(url + '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: warehouseUsername, password: 'WarehouseRewardTest@123', role: 'warehouse' }),
  });
  const warehouseToken = (await warehouseLogin.json() as any).data?.accessToken;
  const WH = { 'Content-Type': 'application/json', Authorization: `Bearer ${warehouseToken}` };
  const wj = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(url + path, { ...init, headers: WH });
    return { s: response.status, b: (await response.json()) as any };
  };
  ok('warehouse account can access manual delivery confirmation', Boolean(warehouseToken));
  for (const bucket of confirmationBuckets) {
    await j('/warehouse/products/activate', { method: 'POST', body: JSON.stringify({ qr: bucket.qrString }) });
  }
  const dispatchConfirmations = await j('/warehouse/dispatch/confirm-scan', {
    method: 'POST',
    body: JSON.stringify({ qrs: confirmationBuckets.map((bucket) => bucket.qrString), dealer: 'Test Dealer' }),
  });
  ok('additional buckets dispatched for manual and scanned receipt tests', dispatchConfirmations.s === 200 && dispatchConfirmations.b.data.length === 2);
  const manualBucketId = confirmationBuckets[0].qr;
  const manualConfirmation = await wj('/warehouse/receive/force-confirm', {
    method: 'POST',
    body: JSON.stringify({ qrs: [manualBucketId] }),
  });
  const manualBucketRecord = await Product.findOne({ qr: manualBucketId }).lean();
  const pendingAfterManual = await wj('/warehouse/receive/pending-deliveries');
  const stockAfterManual = await dj('/dealers/Test%20Dealer/stock');
  ok('manual confirmation marks delivery delivered and updates dealer stock', manualConfirmation.s === 200 && manualConfirmation.b.data.received.some((bucket: any) => bucket.qr === manualBucketId) && manualBucketRecord?.status === 'DEALER' && manualBucketRecord.dealer === 'Test Dealer' && manualBucketRecord.log.filter((entry) => entry.event.includes('MARKED DELIVERED by manufacturer')).length === 1 && stockAfterManual.b.data.some((bucket: any) => bucket.qr === manualBucketId));
  ok('manually confirmed bucket disappears from Pending Delivery', !pendingAfterManual.b.data.some((bucket: any) => bucket.qr === manualBucketId));
  const duplicateManualConfirmation = await wj('/warehouse/receive/force-confirm', {
    method: 'POST',
    body: JSON.stringify({ qrs: [manualBucketId] }),
  });
  ok('repeated manual confirmation does not create a second delivery or invoice', duplicateManualConfirmation.s >= 400 && Boolean(manualBucketRecord?.invoiceId) && await LedgerEntry.countDocuments({ invoiceId: manualBucketRecord?.invoiceId }) === 1);
  const synchronizedRaceBucketId = confirmationBuckets[1].qr;
  const synchronizedConfirmations = await Promise.all([
    wj('/warehouse/receive/force-confirm', { method: 'POST', body: JSON.stringify({ qrs: [synchronizedRaceBucketId] }) }),
    dj('/warehouse/receive/confirm', { method: 'POST', body: JSON.stringify({ dealer: 'Test Dealer', qrs: [confirmationBuckets[1].qrString] }) }),
  ]);
  const synchronizedRecord = await Product.findOne({ qr: synchronizedRaceBucketId }).lean();
  ok('manual confirmation and dealer QR receipt synchronize without duplicate delivery records', synchronizedConfirmations.filter((result) => result.s === 200).length === 1 && synchronizedConfirmations.every((result) => result.s === 200 || result.s === 400 || result.s === 409) && synchronizedRecord?.status === 'DEALER' && synchronizedRecord.log.filter((entry) => entry.event.startsWith('RECEIVED at ') || entry.event.includes('MARKED DELIVERED by manufacturer')).length === 1);
  const otherDealerUsername = `other-reward-test-${Date.now()}`;
  await User.create({
    username: otherDealerUsername,
    passwordHash: await hashPassword('OtherRewardTest@123'),
    role: 'dealer',
    name: 'Other Dealer',
    businessName: 'Other Dealer',
  });
  const otherDealerLogin = await fetch(url + '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: otherDealerUsername, password: 'OtherRewardTest@123', role: 'dealer' }),
  });
  const otherDealerToken = (await otherDealerLogin.json() as any).data?.accessToken;
  const crossDealerLookup = await fetch(`${url}/warehouse/products/${encodeURIComponent(dispatchCurrentQr)}`, {
    headers: { Authorization: `Bearer ${otherDealerToken}` },
  });
  ok('dealer lookup cannot expose another dealer shipment', crossDealerLookup.status === 404);
  const staleSale = await dj('/dealers/sell', {
    method: 'POST',
    body: JSON.stringify({ qr: dispatchBucketQr.qrString, dealer: 'Test Dealer', customerName: 'Stale sticker test' }),
  });
  ok('dealer sale rejects the replaced sticker token', staleSale.s === 409);
  const stockBeforeReceipt = await dj('/dealers/Test%20Dealer/stock');
  ok('dispatched bucket is excluded from dealer on-hand stock until receipt', stockBeforeReceipt.b.data.every((product: any) => product.qr !== dispatchBucketId));
  const unauthorizedReturn = await dj('/dealers/return', {
    method: 'POST',
    body: JSON.stringify({ qr: raceQr.qrString, dealer: 'Test Dealer', reason: 'Unauthorized test', condition: 'resellable' }),
  });
  const factoryAfterRejectedReturn = await Product.findOne({ qr: raceBucketId }).lean();
  ok('dealer cannot return or claim another bucket into stock', unauthorizedReturn.s === 409 && factoryAfterRejectedReturn?.status === 'FACTORY' && factoryAfterRejectedReturn.dealer === undefined);
  const receiptInvoiceCountBefore = await LedgerEntry.countDocuments({ dealer: 'Test Dealer', note: 'Invoice for stock receipt (1 unit(s))' });
  const receiptRequests = await Promise.all([
    dj('/warehouse/receive/confirm', {
      method: 'POST',
      body: JSON.stringify({ dealer: 'Test Dealer', qrs: [dispatchCurrentQr] }),
    }),
    dj('/warehouse/receive/confirm', {
      method: 'POST',
      body: JSON.stringify({ dealer: 'Test Dealer', qrs: [dispatchCurrentQr] }),
    }),
  ]);
  const receipt = receiptRequests.find((response) => response.s === 200);
  const stockAfterReceipt = await dj('/dealers/Test%20Dealer/stock');
  const receiptInvoiceCountAfter = await LedgerEntry.countDocuments({ dealer: 'Test Dealer', note: 'Invoice for stock receipt (1 unit(s))' });
  ok('concurrent receipts create one stock transition and one invoice', receipt?.b.data.received.some((product: any) => product.qr === dispatchBucketId) && receiptRequests.filter((response) => response.s === 409).length === 1 && receiptInvoiceCountAfter === receiptInvoiceCountBefore + 1);
  ok('received bucket appears in dealer stock', stockAfterReceipt.b.data.some((product: any) => product.qr === dispatchBucketId));
  const soldBucket = await dj('/dealers/sell', {
    method: 'POST',
    body: JSON.stringify({ qr: dispatchCurrentQr, dealer: 'Test Dealer', customerName: 'Workflow Painter' }),
  });
  const duplicateSale = await dj('/dealers/sell', {
    method: 'POST',
    body: JSON.stringify({ qr: dispatchCurrentQr, dealer: 'Test Dealer', customerName: 'Second sale attempt' }),
  });
  const stockAfterSale = await dj('/dealers/Test%20Dealer/stock');
  const soldRecord = await Product.findOne({ qr: dispatchBucketId }).lean();
  ok('sale atomically removes the bucket from dealer stock and keeps dealer attribution', soldBucket.s === 200 && duplicateSale.s === 409 && soldRecord?.status === 'SOLD' && soldRecord.holder === 'Workflow Painter' && soldRecord.dealer === 'Test Dealer' && stockAfterSale.b.data.every((product: any) => product.qr !== dispatchBucketId));
  const linkedSaleCoupon = await j('/admin/rewards/barcodes/generate-for-batch', {
    method: 'POST',
    body: JSON.stringify({ batchId: dispatchBatchId, count: 1, label: 'dealer sale workflow' }),
  });
  const saleCode = linkedSaleCoupon.b.data.codes[0];
  ok('sale workflow generates a single coupon linked to its bucket', linkedSaleCoupon.s === 201 && linkedSaleCoupon.b.data.generated === 1 && saleCode.bucketId === dispatchBucketId);
  await j('/admin/rewards/barcodes/activate', { method: 'POST', body: JSON.stringify({ code: saleCode.code }) });
  const painterHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${signPainterToken('9622222222')}` };
  const painterCheckResponse = await fetch(url + '/rewards/check', {
    method: 'POST',
    headers: painterHeaders,
    body: JSON.stringify({ code: saleCode.code }),
  });
  const painterCheck = await painterCheckResponse.json() as any;
  const painterClaimResponse = await fetch(url + '/rewards/claim', {
    method: 'POST',
    headers: painterHeaders,
    body: JSON.stringify({ code: saleCode.code, name: 'Workflow Painter', city: 'Nagpur', upiId: 'workflow@ybl' }),
  });
  const painterClaim = await painterClaimResponse.json() as any;
  const workflowClaimRecord = await RewardClaim.findOne({ bucketId: dispatchBucketId }).lean();
  ok('painter API identifies the sold bucket and original dealer', painterCheckResponse.status === 200 && painterCheck.data.bucketId === dispatchBucketId && painterCheck.data.dealer === 'Test Dealer');
  ok('painter claim API records a single bucket/dealer claim', painterClaimResponse.status === 201 && painterClaim.data.bucketId === dispatchBucketId && painterClaim.data.dealer === 'Test Dealer' && workflowClaimRecord?.bucketId === dispatchBucketId && workflowClaimRecord.dealer === 'Test Dealer');
  const salesAnalytics = await j('/dashboard/sales-analytics?period=monthly');
  ok(
    'sales analytics uses actual bucket receipt, sale, and paid painter claim records',
    salesAnalytics.s === 200 &&
      salesAnalytics.b.data.dealerPurchases.some((row: any) => row.dealer === 'Test Dealer' && row.product === productName && row.buckets > 0) &&
      salesAnalytics.b.data.dealerSales.some((row: any) => row.dealer === 'Test Dealer' && row.product === productName && row.buckets > 0) &&
      salesAnalytics.b.data.painterSales.some((row: any) => row.painter === 'Workflow Painter' && row.dealer === 'Test Dealer' && row.product === productName) &&
      salesAnalytics.b.data.productBreakdown.some((row: any) => row.product === productName && row.purchased > 0 && row.sold > 0 && row.painterSales > 0)
  );
  const productFilteredAnalytics = await j(`/dashboard/sales-analytics?period=monthly&product=${encodeURIComponent(productName)}`);
  ok('sales analytics product filter limits returned metrics', productFilteredAnalytics.s === 200 && productFilteredAnalytics.b.data.dealerPurchases.every((row: any) => row.product === productName));
  const invalidAnalyticsPeriod = await j('/dashboard/sales-analytics?period=quarterly');
  ok('sales analytics rejects unsupported date filters', invalidAnalyticsPeriod.s === 400);
  const duplicateWorkflowClaim = await fetch(url + '/rewards/claim', {
    method: 'POST',
    headers: { ...painterHeaders, Authorization: `Bearer ${signPainterToken('9622222223')}` },
    body: JSON.stringify({ code: saleCode.code, name: 'Other Painter', city: 'Nagpur', upiId: 'other@ybl' }),
  });
  ok('reward coupon cannot be claimed by a second painter', duplicateWorkflowClaim.status === 409);
  const returnedBucket = await dj('/dealers/return', {
    method: 'POST',
    body: JSON.stringify({ qr: dispatchCurrentQr, dealer: 'Test Dealer', reason: 'Verified customer return', condition: 'resellable' }),
  });
  const stockAfterReturn = await dj('/dealers/Test%20Dealer/stock');
  const returnedRecord = await Product.findOne({ qr: dispatchBucketId }).lean();
  const duplicateReturn = await dj('/dealers/return', {
    method: 'POST',
    body: JSON.stringify({ qr: dispatchCurrentQr, dealer: 'Test Dealer', reason: 'Duplicate return', condition: 'resellable' }),
  });
  ok('valid return restores stock once without changing original dealer attribution', returnedBucket.s === 200 && duplicateReturn.s === 409 && returnedRecord?.status === 'DEALER' && returnedRecord.dealer === 'Test Dealer' && stockAfterReturn.b.data.some((product: any) => product.qr === dispatchBucketId));
  const pn = await j('/admin/rewards/painters');
  ok('painters list with claim totals', pn.s === 200 && pn.b.data.some((x: any) => x.mobile === '9876543210' && x.claims === 2 && x.paidPaise === 6500));
  const chkp = await j(`/admin/rewards/claims/${p.claimId}/check`, { method: 'POST' });
  ok('admin "check status" on a non-PROCESSING claim -> 409', chkp.s === 409);
  const wrongRole = await fetch(url + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'dealer1', password: 'Dealer@123', role: 'dealer' }) });
  const dtok = (await wrongRole.json() as any).data?.accessToken;
  const forb = await fetch(url + '/admin/rewards/stats', { headers: { Authorization: `Bearer ${dtok}` } });
  ok('dealer cannot reach admin reward API -> 403', forb.status === 403);

  // ---------- painter HTTP: token -> check -> claim -> history
  const pt = { 'Content-Type': 'application/json', Authorization: `Bearer ${signPainterToken('9811111111')}` };
  const hc = await fetch(url + '/rewards/check', { method: 'POST', headers: pt, body: JSON.stringify({ code: gen.b.data.codes[0].code }) });
  const hcj: any = await hc.json();
  ok('HTTP check', hc.status === 200 && hcj.data.amountPaise === 2550);
  const hcl = await fetch(url + '/rewards/claim', { method: 'POST', headers: pt, body: JSON.stringify({ code: gen.b.data.codes[0].code, name: 'Suresh', city: 'Nagpur', upiId: 'suresh@ybl' }) });
  const hclj: any = await hcl.json();
  ok('HTTP claim -> PAID', hcl.status === 201 && hclj.data.status === 'PAID' && hclj.data.amountPaise === 2550, hclj.data?.message);
  const hh = await fetch(url + '/rewards/claims', { headers: pt });
  const hhj: any = await hh.json();
  ok('HTTP history', hh.status === 200 && hhj.data.length === 1 && hhj.totalPaidPaise === 2550);

  server.close();
  await disconnectDb();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
  process.exit(fails ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });