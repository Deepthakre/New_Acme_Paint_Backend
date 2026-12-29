# TrackPaint / UBS Paint Tracking — Backend API

A secure, production-grade REST API for the `Paint_Tracking_typescript` frontend, built with **Node.js, Express, TypeScript and MongoDB (Mongoose)**.

## Highlights

- **Auth**: JWT access tokens (short-lived, sent in `Authorization: Bearer`) + httpOnly refresh-token cookie, bcrypt password hashing, per-role accounts (`admin`, `warehouse`, `dealer`, `salesrep`, `customer`).
- **Rate limiting**: dedicated brute-force protection on `/api/auth/login` (keyed by IP + username, with `skipSuccessfulRequests`), plus an account-lockout fallback after repeated failures, an OTP-send limiter, a register limiter, and a general API-wide limiter.
- **Pagination**: every list endpoint (`GET /api/.../...`) returns `{ success, data, pagination: { page, limit, totalItems, totalPages, hasNextPage, hasPrevPage } }`, driven by a single shared `paginate()` helper — never a hand-rolled `.slice()`.
- **Validation**: every request body/params/query is parsed through a `zod` schema before it reaches a controller (`middleware/validate.ts`). Bad input never reaches the database layer.
- **Security**: `helmet`, strict `cors` (only your configured frontend origin, `credentials: true`), NoSQL-injection sanitization (`express-mongo-sanitize`) on body/params, `hpp` against parameter pollution, centralized error handler that hides internal errors in production, server-side HMAC signing of every QR code (the secret never reaches the browser bundle — unlike the frontend's dev-only `qr.ts` signer), atomic counters/conditional updates everywhere money or stock changes (no double-spend/double-claim races).
- **Optimized**: compound Mongo indexes on the query shapes the app actually runs (batch/status/holder), `.lean()` reads on every list endpoint, `compression` middleware, connection pooling.

## Getting started

The backend requires Node.js 20.19.0 or newer (Mongoose 9 requirement).

```powershell
Copy-Item .env.example .env
npm install
npm run seed
npm run dev
```

Replace the example secrets in `.env` before starting. The seed script never creates demo accounts by default and always skips them in production. To create local demo accounts, set `SEED_DEMO_ACCOUNTS=true` only when using an isolated local/test database; catalog data can still be seeded without demo accounts.

### Required `.env` values

The required settings are listed in `.env.example`. Replace the example secrets before running the backend:

- `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` / `QR_SIGNING_SECRET` — generate with `openssl rand -hex 32` (or 64). The app refuses to start with short/missing secrets.
- `MONGO_URI` — point at your MongoDB instance (Atlas, local, Docker — anything).
- `DIOTP_API_KEY` — DiOTP API key; keep it in the backend `.env` only, never in the frontend or a `VITE_` variable.

Production admin and warehouse accounts must be provisioned with unique credentials through your deployment's secure account-provisioning process.

## Wiring up the frontend

1. In the frontend project, install axios: `npm install axios`.
2. Add `VITE_API_URL=http://localhost:5000/api` to the frontend's `.env`.
3. The frontend's `src/lib/apiClient.ts` is the typed Axios client for this API. Pages use its API methods for manufacturing, warehouse, dashboard, and rewards workflows.
4. Existing pages get real backend data as flat arrays (via an internal `getAll()` helper that pages through the API automatically) so nothing else breaks. When you're ready to add real pagination controls (page numbers, "load more", etc.) to a specific screen, use the `paged.*` helpers exported from the same file instead — they return `{ data, pagination }` for that one page.

## Project layout

```
src/
  config/        env validation, DB connection, company info
  models/        Mongoose schemas (User, Product, Batch, Carton, Order, LedgerEntry, Voucher, Painter, RewardRate, RewardBarcode, RewardClaim, AuditLog, Counter, ...)
  validators/    zod schemas, one file per domain
  middleware/    auth (JWT + RBAC), rate limiters, validate(), sanitize, error handler
  controllers/   business logic, one file per domain
  routes/        Express routers wiring validators + middleware + controllers
  services/      shared logic (invoice generation) used by multiple controllers
  utils/         logger, ApiError, asyncHandler, JWT helpers, QR signing, pagination
  seed/          demo data seed script
  app.ts         Express app assembly (security middleware stack)
  server.ts      process bootstrap + graceful shutdown
```

## API surface (all under `/api`)

- `POST /auth/register` (dealer/customer), `POST /auth/salesreps` (admin-only), `POST /auth/login` (rate-limited), `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`
- `GET/POST/PUT/DELETE /catalog` — product master data
- `GET/POST /manufacturing/batches`, `GET /manufacturing/batches/:id/labels`, `GET /manufacturing/cartons/:id`, `GET /manufacturing/batches/activation-summary`, `POST /manufacturing/buckets/:bucketId/replace-qr`
- `GET /warehouse/products`, `POST /warehouse/products/activate`, `POST /warehouse/products/:qr/deactivate`
- `GET /warehouse/dispatch/overview`, `POST /warehouse/dispatch/by-quantity|scan|confirm-scan`
- `POST /warehouse/receive/confirm|force-confirm`, `GET /warehouse/receive/shortages|pending-deliveries`
- `GET /dealers/:dealer/stock|purchase-history|balance`, `POST /dealers/sell|return`, `GET /dealers/payment-status`
- `GET/POST /orders`, `POST /orders/:id/decision`
- `GET /ledger`, `GET /ledger/:dealer`, `POST /ledger/charge|payment`
- `GET/POST/PUT /accessories`, `POST /accessories/:sku/stock-in|sell`
- Painter reward programme (sticker QR -> automatic UPI payout) — see `REWARD_MODULE.md`:
  - `POST /rewards/otp/send|resend|verify` (mobile OTP -> short session token), `POST /rewards/check`, `POST /rewards/claim`, `GET /rewards/claims`, `POST /rewards/claims/:id/retry`
  - `POST /webhooks/payout` (HMAC-verified RazorpayX callback)
  - Admin (`/admin/rewards/*`): `rates`, `barcodes/generate|generate-for-batch|summary|activate|void`, `claims`, `claims/:id/retry|check`, `painters`, `stats`
- `POST /vouchers/send-otp`, `POST /vouchers/redeem`, `GET /vouchers/:dealer`
- `GET /dashboard/stats`, `GET /dashboard/manufacturer-tracking`
- `GET /verify?qr=...` — public, rate-limited, checks the HMAC signature server-side

## Notes / production checklist

- Rate limiters use express-rate-limit's in-memory store, correct for a single instance. If you scale to multiple instances/containers behind a load balancer, swap in a shared store (e.g. `rate-limit-redis`) so the login limit is enforced globally, not per-instance.
- Batch creation, dispatch, receipt, manual delivery confirmation, reward claiming, and marking a bucket sold after a paid reward use MongoDB transactions. Production must use a replica set; development on a standalone MongoDB explicitly falls back without transaction guarantees.
- Production disables Mongoose `autoIndex`. Run `npm run db:indexes` during deployment to create all declared model indexes; resolve any duplicate legacy data before applying unique indexes.
- Painter and voucher OTPs use DiOTP from `src/services/sms.service.ts`: DiOTP generates, sends, and verifies the code. The backend stores only the provider request ID and request metadata, enforces its own expiry, cooldown, and rate limits, and never logs OTP values. Missing configuration or provider failures return an error. Painter resend starts a fresh DiOTP send with an idempotency key after the 30-second cooldown.
- Dealers can only read/act on their own dealer account (`enforceOwnDealer` in `middleware/auth.ts`).
- `POST /auth/logout` no longer needs a valid access token; it uses the refresh cookie. Set `COOKIE_SAMESITE` if the frontend is on a different site.
- CORS is locked to `CORS_ORIGINS` in `.env` — add every real frontend origin (including your production domain) there.


## Painter reward programme

Setup, env vars, Razorpay steps and go-live checklist: **`REWARD_MODULE.md`**.
