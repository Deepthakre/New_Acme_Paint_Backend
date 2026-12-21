/**
 * Checks your RazorpayX TEST keys without touching the database.
 *   npm run razorpay:check              -> contact + fund account + Rs 1 test payout
 *   npm run razorpay:check -- pout_xxx  -> current status of a payout
 */
import { env } from '../config/env';
import { gateway } from '../services/payoutGateway.service';

async function main() {
  if (gateway.scope !== 'razorpay:test') {
    throw new Error(`Refusing to run: set PAYOUT_PROVIDER=razorpay and a rzp_test_ key (current mode: ${gateway.scope}).`);
  }
  const existing = process.argv[2];
  if (existing) return console.log(await gateway.fetchPayout(existing));

  const ref = `sbx-${Date.now()}`;
  console.log('Using test key', env.RAZORPAY_KEY_ID);
  const contactId = await gateway.createContact({ name: 'Sandbox Painter', mobile: '9999999999', referenceId: ref });
  console.log('1. contact      ', contactId);
  const fundAccountId = await gateway.createFundAccount({ contactId, upiId: 'success@razorpay' });
  console.log('2. fund account ', fundAccountId);
  const payout = await gateway.createPayout({ fundAccountId, amountPaise: 100, referenceId: ref, narration: 'Sandbox check' });
  console.log('3. payout       ', payout.id, payout.result, payout.failureReason ?? '');
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});