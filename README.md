# SnapShop API

Fastify API, database migrations and backend services for SnapShop.

## Setup

```bash
npm ci
npm run dev
```

Configure the variables in `.env.example` in the API process environment. The API does not load an env file automatically. `SUPABASE_URL` is required so the API can verify current asymmetric Supabase access tokens through the project's JWKS endpoint. `SUPABASE_JWT_SECRET` is needed only when the project uses legacy HS256 tokens. Keep database credentials, JWT secrets, payment secrets, AI credentials, storage credentials and email provider credentials on the backend only. The same `OBSERVABILITY_INGEST_SECRET` must also be set on the frontend.

## Deployment

Deploy this repository as a Node service with this folder as the repository root. Use Node 22 or newer, `npm ci` for install, `npm run build` for build and `npm start` to run. Configure `/health` as the health check and set `CORS_ORIGINS` to the deployed web origin. Set `WEB_URL` and `APP_PUBLIC_URL` to the canonical SnapShop web origin.

Apply the SQL migrations in `supabase/migrations` to the connected Supabase project before enabling the corresponding features. Configure Google Cloud Storage for product media and support attachments. `google-cloud-storage-cors.json` documents the bucket CORS settings needed for signed browser uploads.

The API resolves `#theme-contract` through the backend's `package.json` imports map. Keep `packages/theme-contract/src/index.js` and `packages/theme-contract/src/index.d.ts` together in the backend repository. Both the build and the running service need the bundled contract. Render can use `npm ci && npm run build` and `npm start` with the backend repository root as the working directory.
