# SnapShop API

Fastify API, database migrations and backend services for SnapShop.

## Setup

```bash
npm ci
npm run dev
```

Configure the variables in `.env.example` in the API process environment. The API does not load an env file automatically. Keep database credentials, Supabase JWT secret, payment secrets, AI credentials, storage credentials and email provider credentials on the backend only. The same `OBSERVABILITY_INGEST_SECRET` must also be set on the frontend.

## Deployment

Deploy this repository as a Node service with this folder as the repository root. Use Node 22 or newer, `npm ci` for install, `npm run build` for build and `npm start` to run. Configure `/health` as the health check and set `CORS_ORIGINS` to the deployed web origin. Set `WEB_URL` and `APP_PUBLIC_URL` to the canonical SnapShop web origin.

Apply the SQL migrations in `supabase/migrations` to the connected Supabase project before enabling the corresponding features. Configure Google Cloud Storage for product media and support attachments. `google-cloud-storage-cors.json` documents the bucket CORS settings needed for signed browser uploads.

The theme contract is included under `packages/theme-contract` and installed with a local file dependency, so this API does not need the frontend repository to install or build.
