import { sql } from 'kysely';
import { createDb } from './db/index.js';
import { getSupabaseStorage } from './object-storage.js';

let failed = false;

function report(label: string, state: 'verified' | 'configured' | 'unverified' | 'missing' | 'failed', detail: string) {
  console.log(`${state.toUpperCase()}  ${label} — ${detail}`);
}

function configured(...keys: string[]) {
  return keys.every(key => Boolean(process.env[key]?.trim()));
}

function describeConfig(label: string, keys: string[]) {
  const missing = keys.filter(key => !configured(key));
  if (missing.length) report(label, 'missing', missing.join(', '));
  else report(label, 'configured', 'Environment values present. Confirm provider account and delivery in its dashboard.');
}

async function database() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString?.trim()) {
    failed = true;
    return report('Database', 'missing', 'DATABASE_URL');
  }

  let db: ReturnType<typeof createDb> | undefined;
  try {
    db = createDb(connectionString, { connectionTimeoutMillis: 5000, query_timeout: 5000 });
    const result = await sql<{ missing: string[] }>`
      select array(select name from unnest(array[
        'stores', 'platform_subscriptions', 'storefronts', 'store_theme_editor_configs',
        'store_stripe_accounts', 'store_paypal_accounts', 'platform_support_attachments', 'storefront_media_assets'
      ]) as tables(name) where to_regclass('public.' || name) is null) as missing
    `.execute(db);
    const missing = result.rows[0]?.missing ?? [];
    if (missing.length) {
      failed = true;
      return report('Database', 'failed', `Required tables missing: ${missing.join(', ')}. Compare migration history before applying changes.`);
    }
    report('Database', 'verified', 'Connected and found the required launch tables.');
  } catch {
    failed = true;
    report('Database', 'failed', 'Connection or schema query failed.');
  } finally {
    await db?.destroy();
  }
}

async function storage() {
  const storage = getSupabaseStorage();
  if (!storage) {
    failed = true;
    return report('Supabase Storage', 'missing', 'SUPABASE_URL and SUPABASE_STORAGE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY)');
  }

  try {
    await storage.requirePrivateBucket();
    report('Supabase Storage', 'verified', 'The configured bucket is reachable and private.');
  } catch {
    failed = true;
    report('Supabase Storage', 'failed', 'The bucket is missing, public, or inaccessible to the API key.');
  }
}

async function main() {
  describeConfig('Supabase Auth', ['SUPABASE_URL']);
  report('Email verification and password recovery', 'unverified', 'Confirm site URL, redirect allowlist, and delivery with a test account.');
  describeConfig('Public web and CORS', ['WEB_URL', 'APP_PUBLIC_URL', 'CORS_ORIGINS']);
  describeConfig('Stripe Billing', ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']);
  describeConfig('Stripe storefront checkout', ['STRIPE_SECRET_KEY', 'STRIPE_PUBLISHABLE_KEY']);
  if (configured('STRIPE_CONNECT_WEBHOOK_SECRET')) {
    report('Stripe Connect webhook', 'configured', 'Verify connected-account event delivery at /webhooks/stripe/connect.');
  } else if (configured('STRIPE_WEBHOOK_SECRET')) {
    report('Stripe Connect webhook', 'unverified', 'Using the legacy shared webhook. For separate destinations, set STRIPE_CONNECT_WEBHOOK_SECRET.');
  } else {
    report('Stripe Connect webhook', 'missing', 'STRIPE_CONNECT_WEBHOOK_SECRET');
  }
  describeConfig('PayPal storefront checkout', ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID']);
  describeConfig('PayPal merchant onboarding', ['PAYPAL_PARTNER_MERCHANT_ID', 'PAYPAL_PARTNER_ATTRIBUTION_ID']);
  if (configured('PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET') && process.env.PAYPAL_ENV !== 'live') {
    report('PayPal environment', 'configured', 'Sandbox mode.');
  }
  describeConfig('Support outbound email', ['RESEND_API_KEY', 'SUPPORT_FROM_EMAIL']);
  describeConfig('Support inbound email', ['RESEND_API_KEY', 'SUPPORT_INBOUND_EMAIL', 'RESEND_INBOUND_WEBHOOK_SECRET']);
  describeConfig('SnapBot', ['AI_MODEL', 'GEMINI_API_KEY']);
  describeConfig('Frontend error reporting', ['OBSERVABILITY_INGEST_SECRET']);
  describeConfig('Merchant integration credentials', ['APP_CREDENTIALS_ENCRYPTION_KEY']);

  await Promise.all([database(), storage()]);
  if (failed) process.exitCode = 1;
}

void main().catch(() => {
  console.error('Launch check could not complete.');
  process.exitCode = 1;
});
