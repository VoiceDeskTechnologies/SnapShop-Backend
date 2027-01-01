# SnapShop API

Fastify API, database migrations and backend services for SnapShop.

## Setup

```bash
npm ci
npm run dev
```

Configure the variables in `.env.example` in the API process environment. The API does not load an env file automatically. `SUPABASE_URL` is required so the API can verify current asymmetric Supabase access tokens through the project's JWKS endpoint. `SUPABASE_JWT_SECRET` is needed only when the project uses legacy HS256 tokens. Keep database credentials, JWT secrets, payment secrets, AI credentials, storage credentials and email provider credentials on the backend only. The same `OBSERVABILITY_INGEST_SECRET` must also be set on the frontend.

## Deployment

Deploy this repository as a Node service with this folder as the repository root. Use Node 22 or newer, `npm ci` for install, `npm run build` for build and `npm start` to run. Configure `/ready` as the health check for database-backed readiness and set `CORS_ORIGINS` to the deployed web origin. Set `WEB_URL` and `APP_PUBLIC_URL` to the canonical SnapShop web origin.

Apply the SQL migrations from this repository's `supabase/migrations` directory to the connected Supabase project before enabling the corresponding features.

## Launch verification

After building, run `npm run launch:check` in the API environment. It checks database connectivity, required tables, and private Supabase Storage access. It reports missing provider settings by name and exits nonzero if database or storage verification fails. Provider environment values alone do not prove wallet, webhook, or email delivery.

- In Supabase Auth, set the Site URL to the production web origin and allow `<web-origin>/auth/recovery` as a redirect URL. Verify registration email and the password reset flow with a test account.
- In Stripe, create an account event destination at `<api-origin>/webhooks/stripe` for `customer.subscription.created`, `customer.subscription.updated`, and `customer.subscription.deleted`. Set that destination's signing secret as `STRIPE_WEBHOOK_SECRET`.
- For Stripe storefront payments, create a connected-account event destination at `<api-origin>/webhooks/stripe/connect` and set its signing secret as `STRIPE_CONNECT_WEBHOOK_SECRET`. Subscribe to `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.canceled`, `charge.refunded`, `refund.updated`, `refund.failed`, and the `charge.dispute.created`, `charge.dispute.updated`, and `charge.dispute.closed` events.
- Set `PAYPAL_ENV=live` on the production API when using the approved live PayPal app. Subscribe that app's `<api-origin>/webhooks/paypal` destination to `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.REFUNDED`, and the customer dispute events. Set the destination ID as `PAYPAL_WEBHOOK_ID`. From Settings > Payments, finish PayPal seller onboarding and verify that the published theme has **Cart > Show PayPal at checkout** enabled.
- Connect and enable Stripe in Settings > Payments for each storefront. Platform plan subscriptions use the platform Stripe account and receive confirmation from its account webhook. Test storefront payment and plan billing separately in the providers' test environments.
- Confirm the Resend sender domain, outbound test delivery, and the inbound support address and webhook at `<api-origin>/webhooks/resend/support`.
- Confirm the production domain points to the intended deployment. Test a published storefront, media, shipping, taxes, and a sandbox checkout with that store?s settings before accepting orders.

## Supabase Storage

Set `SUPABASE_STORAGE_SECRET_KEY` on the API host using the Supabase project's server-only secret key. The API also accepts a legacy `SUPABASE_SERVICE_ROLE_KEY`. It uses `SUPABASE_URL` and the private bucket named by `SUPABASE_STORAGE_BUCKET`, which defaults to `snapshop-assets`.

Run `npm run build` and `npm run storage:setup` with these settings to create the private bucket. If the bucket exists, the setup command checks that it is private. Storefront uploads use signed URLs, and support attachments require an authorized user to request a short-lived download link. Set the project's Storage upload limit high enough for the media you use. SnapShop accepts videos up to 500 MiB and 3D models up to 100 MiB.

For an existing Google bucket, keep its `GOOGLE_CLOUD_*` settings on the API during the rollout so existing files still resolve. After the new API is taking uploads, run `npm run storage:migrate` with the same Storage settings, `DATABASE_URL`, and the Google source credentials. The command copies database-referenced objects under their original keys, verifies the bytes and metadata, and exits unsuccessfully if any object could not be verified. It can be rerun and leaves the source files in place.

After old uploads have finished, rerun the migration for a final check. When it completes with zero failures, remove `GOOGLE_CLOUD_STORAGE_BUCKET` from the API environment and restart the API to serve those same object keys from Supabase. Keep the original bucket until storefront media and private attachment downloads have been checked after the switch.

The API resolves `#theme-contract` through the backend's `package.json` imports map. Keep `packages/theme-contract/src/index.js` and `packages/theme-contract/src/index.d.ts` together in the backend repository. Both the build and the running service need the bundled contract. Render can use `npm ci && npm run build` and `npm start` with the backend repository root as the working directory.
