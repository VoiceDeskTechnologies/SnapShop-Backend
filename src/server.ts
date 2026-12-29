import { loadConfig } from './config.js';
import { buildApp } from './app.js';
import { createSupabaseVerifier } from './auth.js';
import { createDb } from './db/index.js';

const config = loadConfig();
const app = await buildApp({
  db: createDb(config.DATABASE_URL, { connectionTimeoutMillis: 4000 }),
  verifyToken: createSupabaseVerifier(config.SUPABASE_URL, config.SUPABASE_JWT_SECRET),
  corsOrigins: config.CORS_ORIGINS.split(',').map((o) => o.trim()),
  rateLimitMax: config.RATE_LIMIT_MAX,
  appCredentialsEncryptionKey: config.APP_CREDENTIALS_ENCRYPTION_KEY,
  appPublicUrl: config.APP_PUBLIC_URL,
});

await app.listen({ port: config.PORT, host: '0.0.0.0' });
