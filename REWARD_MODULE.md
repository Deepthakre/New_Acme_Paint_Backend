# Painter Reward Module (sticker QR → automatic UPI payout)

## Flow
1. **Admin → Painter Rewards → Reward rates**: set ₹ reward per bucket size (20L, 10L, 4L, 1L …).
2. **Generate & print → Link to paint buckets**: select a manufacturing batch. The API creates one unique coupon for each selected bucket that has not already been linked; every coupon stores the common `Product.qr` Bucket ID. Print the one-time codes and Bucket IDs, or download the CSV. Runs are limited to 1000 coupons; repeat for larger batches. Coupons start inactive.
3. Admin scans each printed reward coupon in **Activate stickers** (camera or barcode scanner gun). Only activated coupons whose bucket has reached dealer stock can be claimed. Cancel unused/lost coupons from **Printed stickers**.
4. Put the activated reward coupon **inside its matching paint bucket**.
5. Painter scans the coupon (phone camera) → site opens → **mobile OTP** → sees the reward amount, Bucket ID, and dealer → enters **name, city, UPI ID** → confirms the UPI ID payout destination.
6. Server verifies the linked bucket and dealer, atomically marks the coupon used, creates a bucket/dealer-attributed claim, and **sends the money to the UPI ID via RazorpayX** — nobody presses anything.
7. Result arrives by webhook (and a background job re-checks missed ones / retries unfinished ones every minute).
   Wrong UPI ID → claim shows *Failed*; painter fixes UPI on the same page (or Admin presses Retry).

## Safety built in
- Secret code: 60-bit random + checksum; DB stores only its HMAC. New coupons start inactive; admin activation and painter claiming are atomic status transitions. Unique sparse indexes enforce one coupon per Bucket ID and one claim per coupon/Bucket ID.
- Bucket QR replacements retain the same Bucket ID, rotate the signed QR version, and append actor, reason, and timestamp to the product history. Previous signed QR tokens are rejected by verification, activation, dispatch, receipt, sale, and return.
- Warehouse dispatch stores the assigned dealer immediately and moves buckets to transit; dealer QR receipt or authorized manufacturer/warehouse manual confirmation transitions them to on-hand dealer stock. Both paths share the same transactional state check, invoice, history, and pending-delivery update, so only one can confirm a bucket.
- Dealer sales atomically change `DEALER` to `SOLD`, so stock drops immediately; returns are accepted only for buckets previously sold by that same dealer and never overwrite the original dealer attribution.
- Gateway idempotency key `<claimId>-<attempt>` → a retry can never pay twice. Timeouts never mark a claim failed — it is retried.
- Webhook: HMAC-verified raw body; late/duplicate/other-attempt events ignored. A late failed event cannot downgrade a paid claim; only an explicit `payout.reversed` event can do that.
- Limits: 10 check/claim per 10 min per mobile, 30/min per IP, `REWARD_MAX_CLAIMS_PER_DAY` per mobile, `PAYOUT_MAX_PAISE` per reward. Admin can block a painter.
- Production refuses to start with `PAYOUT_PROVIDER=mock`.

## Go-live checklist
1. **SMS provider**: configure `DIOTP_API_KEY` in the backend `.env` (never in the frontend). DiOTP generates and sends the six-digit OTP over SMS using its shared approved DLT header/template; your own DLT registration is not required to start. The backend verifies using the provider request ID and code. Resend sends a fresh code after a 30-second application cooldown, protected by an idempotency key and request rate limits. Provider failures return an error and OTP values are never logged. New DiOTP trial accounts can only send to the mobile number verified during DiOTP signup until the account is approved for live sending.
2. **RazorpayX**: create or activate a RazorpayX business account, complete and get KYC verified, allowlist the backend server IP, fund the account, and set `PAYOUT_PROVIDER=razorpay`, `RAZORPAY_KEY_ID/SECRET`, `RAZORPAY_ACCOUNT_NUMBER`.
   Webhook URL `https://<backend>/api/webhooks/payout`, events `payout.processed`, `payout.failed`, `payout.reversed`, secret = `PAYOUT_WEBHOOK_SECRET`.
   India direct payouts support UPI VPA and bank-account destinations; a mobile number alone is not a direct payout destination. RazorpayX Payout Links can be sent to a mobile number, but the painter must follow the link and supply a UPI ID or bank details. This flow is not enabled by this UPI-only reward module.
   **Test in Razorpay test mode first** – the adapter is written to Razorpay's documented API but was tested here only against a mock gateway.
   Keep RazorpayX balance funded (low balance → payouts wait as "Processing").
3. Run `npm run db:indexes` after deploying these schema changes (production has autoIndex off); it creates declared indexes without dropping existing indexes. Existing duplicate QR/coupon data must be reconciled before unique index creation succeeds.
4. Frontend env: `VITE_API_URL`, and **`VITE_PUBLIC_URL`** = your real site (printed in the sticker QR).
5. Old module data: `npm run db:drop-old-rewards` (report first; pay any old wallet balances; then `-- --confirm`).
6. Print 1 test sticker, scan with a phone, claim with a real small amount.

## Tests
`npm run test:reward` — integration test (needs an isolated MongoDB **replica set** in `MONGO_URI`, uses a mock gateway; never point it at production). Exercises real HTTP APIs and DB records for manufacture, activation/replacement, dispatch, receipt, dealer stock decrement on sale, coupon mapping, painter claim, payout webhooks, duplicate attempts, and dealer attribution.

## What was removed
Campaigns/budget, fraud-hold queue, wallet ledger + withdrawals, admin notifications, painter login/refresh cookie, "type bucket PRD id" step.
`POST /admin/rewards/barcodes/generate` retains its request/response shape but now links every new coupon to an unlinked paint bucket of the requested size. `POST /admin/rewards/barcodes/generate-for-batch` remains available for explicit batch selection. Legacy coupons without a verified bucket mapping are not claimable and must be reconciled manually before rollout; there is no safe automatic mapping for already-printed stickers.
