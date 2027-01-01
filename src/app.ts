import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { sql } from 'kysely';
import { ZodError } from 'zod';
import type { TokenVerifier } from './auth.js';
import type { Db } from './db/index.js';
import type { FastifyRequest } from 'fastify';
import { analyticsRoutes } from './routes/analytics.js';
import { publicAnalyticsRoutes } from './routes/public-analytics.js';
import { customerRoutes } from './routes/customers.js';
import { collectionRoutes } from './routes/collections.js';
import { contentRoutes, publicContentRoutes } from './routes/content.js';
import { meRoutes } from './routes/me.js';
import { marketingRoutes } from './routes/marketing.js';
import { orderRoutes } from './routes/orders.js';
import { overviewRoutes } from './routes/overview.js';
import { policyRoutes, publicPolicyRoutes } from './routes/policies.js';
import { productRoutes } from './routes/products.js';
import { storeRoutes } from './routes/stores.js';
import { staffRoutes } from './routes/staff.js';
import { settingsRoutes } from './routes/settings.js';
import { shippingRoutes } from './routes/shipping.js';
import { navigationRoutes } from './routes/navigation.js';
import { themeCatalogueRoutes } from './routes/themes.js';
import { themeInstallationRoutes } from './routes/theme-installations.js';
import { themeEditorRoutes } from './routes/theme-editor.js';
import { publicStorefrontRoutes, storefrontManagementRoutes } from './routes/storefront.js';
import { platformAdminRoutes } from './routes/platform-admin.js';
import { supportLiveRoutes } from './routes/support-live.js';
import { publicPaymentRoutes, storePaymentRoutes } from './routes/payments.js';
import { platformPaymentRoutes } from './routes/platform-payments.js';
import { payoutRoutes } from './routes/payouts.js';
import { forumRoutes, publicForumRoutes } from './routes/forum.js';
import { snapbotRoutes } from './routes/snapbot.js';
import { appStoreRoutes, publicAppRoutes } from './routes/apps.js';
import { publicAuthRoutes } from './routes/public-auth.js';
import { observabilityRoutes } from './routes/observability.js';
import { storefrontCartRoutes } from './routes/storefront-cart.js';
import { paymentWebhookRoutes } from './routes/payment-webhooks.js';
import { supportInboundWebhookRoutes } from './routes/support-webhooks.js';

export interface AppOptions {
  db: Db;
  verifyToken: TokenVerifier;
  corsOrigins?: string[];
  rateLimitMax?: number;
  appCredentialsEncryptionKey?: string;
  appPublicUrl?: string;
  observabilityIngestSecret?: string;
}

declare module 'fastify' {
  interface FastifyRequest { monitorIssue?: { code: string | null; message: string }; rawBody?: Buffer }
}

function suggestedFix(status: number, code: string | null) {
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ENOTFOUND') return 'Check the dependency hostname, service health, credentials, and outbound network access; retry after it is reachable.';
  if (code === '23505' || status === 409) return 'Check for a duplicate record or retry with a fresh idempotency key.';
  if (code === '23503') return 'Verify the referenced record exists and belongs to this store before retrying.';
  if (code === '22P02' || status === 400 || code === 'validation_error') return 'Check the request fields and types against the endpoint validation rules.';
  if (status === 401) return 'Check the session or API token, then sign in again if it has expired.';
  if (status === 403) return 'Review the user, staff role, and required permission for this operation.';
  if (status === 404) return 'Verify the route and record ID. For store requests, confirm the caller belongs to that store.';
  if (status === 429) return 'Reduce request frequency and retry after the rate limit window.';
  if (status === 502 || status === 503 || status === 504) return 'Check the relevant provider or database health, credentials, and network connectivity; retry after service recovery.';
  if (status >= 500) return 'Inspect the API logs for the request ID and stack trace, then check database and provider health.';
  return 'Review the request and response details, then retry after correcting the reported condition.';
}

type RequestLogContext = { requestId: string; method: string; route: string; url: string; storeId?: string; slug?: string; source: 'platform'|'merchant'|'storefront'|'frontend'; statusCode?: number; severity?: 'warning'|'error'; message?: string; stack?: string; code?: string|null };
const safeLogMessage = (value: string) => value.replace(/\b(password|token|secret|authorization|api[_-]?key)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[redacted]').slice(0, 1000);

async function persistOperationalLog(db: Db, context: RequestLogContext) {
  let store: { id: string; name: string; slug: string; merchant_email: string | null } | undefined;
  if (context.storeId && /^[0-9a-f-]{36}$/i.test(context.storeId)) {
    store = await db.selectFrom('stores as s').innerJoin('organisations as o','o.id','s.organisation_id').innerJoin('profiles as p','p.id','o.owner_id')
      .select(['s.id','s.name','s.slug','p.email as merchant_email']).where('s.id','=',context.storeId).executeTakeFirst();
  } else if (context.slug) {
    store = await db.selectFrom('stores as s').innerJoin('organisations as o','o.id','s.organisation_id').innerJoin('profiles as p','p.id','o.owner_id')
      .select(['s.id','s.name','s.slug','p.email as merchant_email']).where('s.slug','=',context.slug).executeTakeFirst();
  }
  const status = context.statusCode ?? 200;
  const code = context.code ?? (context.statusCode ? `HTTP_${context.statusCode}` : null);
  await db.insertInto('platform_error_logs').values({
    request_id: context.requestId.slice(0, 120), severity: context.severity ?? (status >= 500 ? 'error' : 'warning'),
    source: store ? context.source : context.source === 'storefront' ? 'platform' : context.source, store_id: store?.id ?? null,
    store_name: store?.name ?? null, store_slug: store?.slug ?? null, merchant_email: store?.merchant_email ?? null,
    method: context.method, route: context.route.slice(0, 300), status_code: context.statusCode ?? null, error_code: code,
    message: safeLogMessage(context.message ?? `Request returned HTTP ${status}`), suggested_fix: suggestedFix(status, code),
    stack_trace: context.stack ? safeLogMessage(context.stack).slice(0,12000) : null, environment: process.env.NODE_ENV ?? 'unknown',
  }).execute();
}

async function persistRequestIssue(db: Db, req: FastifyRequest, status: number) {
  if (status < 400 || req.url.startsWith('/health') || req.url.startsWith('/ready') || req.url.includes('/platform/error-logs')) return;
  const params = req.params as { storeId?: string; slug?: string } | undefined;
  const source = req.tenant || req.url.startsWith('/v1/stores/') ? 'merchant' : params?.slug ? 'storefront' : 'platform';
  const issue = req.monitorIssue;
  await persistOperationalLog(db, { requestId:req.id, method:req.method, route:req.routeOptions.url??req.url.split('?')[0]??'/', url:req.url,
    storeId:req.tenant?.storeId??params?.storeId, slug:params?.slug, source, statusCode:status,
    severity:status>=500?'error':'warning', code:issue?.code??`HTTP_${status}`, message:issue?.message??`Request returned HTTP ${status}` });
}

export async function buildApp({ db, verifyToken, corsOrigins = [], rateLimitMax = 300, appCredentialsEncryptionKey, appPublicUrl, observabilityIngestSecret = process.env.OBSERVABILITY_INGEST_SECRET }: AppOptions) {
  const requestContexts = new Map<string, RequestLogContext>();
  const requestLogWrites = new Map<string, Promise<boolean>[]>();
  const logStream = {
    write(line: string) {
      process.stdout.write(line);
      for (const entry of line.split('\n')) {
        if (!entry) continue;
        let record: Record<string, unknown>;
        try { record = JSON.parse(entry) as Record<string, unknown>; } catch { continue; }
        const level = Number(record.level ?? 0);
        if (level < 40) continue;
        const requestId = record.reqId === undefined ? null : String(record.reqId);
        const base = requestId ? requestContexts.get(requestId) : undefined;
        if (base?.route === '/ready') continue;
        const reportedStoreId = typeof (record.storeId??record.store_id)==='string' ? String(record.storeId??record.store_id) : undefined;
        const reportedStoreSlug = typeof record.storeSlug==='string' ? record.storeSlug : undefined;
        const err = record.err && typeof record.err === 'object' ? record.err as Record<string, unknown> : null;
        const msg = String(record.msg ?? 'Backend warning or error');
        const detail = typeof err?.message === 'string' ? `${msg}: ${err.message}` : msg;
        const context: RequestLogContext = {
          ...(base ?? { requestId:requestId??`system-${Date.now()}-${Math.random().toString(36).slice(2)}`, method:'SYSTEM', route:'background worker', url:'', source:'platform' }),
          requestId:base?.requestId??requestId??`system-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          ...(reportedStoreId?{storeId:reportedStoreId}:{}), ...(reportedStoreSlug?{slug:reportedStoreSlug}:{}),
          ...(reportedStoreId||reportedStoreSlug?{source:'merchant' as const}:{}),
          ...(typeof record.jobId==='string'?{route:`background job ${record.jobId}`} : {}),
          severity:level>=50?'error':'warning', code:typeof err?.code==='string'?err.code:typeof record.code==='string'?record.code:null,
          message:detail, ...(typeof err?.stack==='string'?{stack:err.stack}:{}),
        };
        const write = persistOperationalLog(db, context).then(()=>true).catch((error:unknown)=>{process.stderr.write(`Unable to persist operational log: ${String(error)}\n`);return false;});
        if (requestId) requestLogWrites.set(requestId,[...(requestLogWrites.get(requestId)??[]),write]);
      }
    },
  };
  const isRender = Boolean(process.env.RENDER_SERVICE_ID);
  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test' ? { level:process.env.LOG_LEVEL??'info', stream:logStream } : false,
    // Render forwards public traffic from loopback. Trust only that proxy
    // address so rate limits use each visitor's forwarded client IP instead
    // of making every Render visitor share the loopback IP bucket.
    trustProxy: isRender
      ? (address) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
      : false,
  });

  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs:'buffer' }, (req, body, done) => {
    const rawBody = Buffer.isBuffer(body) ? body : Buffer.from(body);
    req.rawBody = rawBody;
    try { done(null, JSON.parse(rawBody.toString('utf8')) as unknown); }
    catch { const error = new SyntaxError('Invalid JSON body') as SyntaxError & { statusCode: number }; error.statusCode = 400; done(error); }
  });

  await app.register(helmet);
  await app.register(cors, { origin: corsOrigins, credentials: true });
  await app.register(rateLimit, { max: rateLimitMax, timeWindow: '1 minute' });

  app.addHook('onRequest', async (req) => {
    const params = req.params as {storeId?:string;slug?:string}|undefined;
    requestContexts.set(req.id,{requestId:req.id,method:req.method,route:req.routeOptions.url??req.url.split('?')[0]??'/',url:req.url,storeId:params?.storeId,slug:params?.slug,source:req.url.startsWith('/v1/stores/')?'merchant':params?.slug?'storefront':'platform'});
  });
  app.addHook('onResponse', async (req, reply) => {
    try {
      const writes=requestLogWrites.get(req.id)??[];
      const persisted=await Promise.all(writes);
      if(reply.statusCode>=400&&!persisted.some(Boolean)) await persistRequestIssue(db,req,reply.statusCode);
    }
    catch (error) { req.log.error({ err: error }, 'Could not persist platform error log'); }
    finally { requestContexts.delete(req.id); requestLogWrites.delete(req.id); }
  });
  const logRetentionTimer=setInterval(()=>{
    void db.deleteFrom('platform_error_logs').where('created_at','<',new Date(Date.now()-90*24*60*60*1000)).execute()
      .catch((error:unknown)=>app.log.error({err:error},'Operational log retention cleanup failed'));
  },24*60*60*1000);
  logRetentionTimer.unref();
  app.addHook('onClose',async()=>clearInterval(logRetentionTimer));

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      req.monitorIssue = { code: 'validation_error', message: `Request validation failed: ${err.issues.slice(0, 4).map((issue) => `${issue.path.join('.') || 'request'} ${issue.message}`).join('; ')}` };
      return reply.code(400).send({ error: 'validation_error', issues: err.issues });
    }
    const e = err as { statusCode?: number; code?: string; message: string };
    req.monitorIssue = { code: e.code ?? null, message: e.message || 'Unhandled server error.' };
    if (e.code === '23505') return reply.code(409).send({ error: 'conflict' });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message });
    req.log.error(err);
    return reply.code(500).send({ error: 'internal_error' });
  });

  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/ready', async (req, reply) => {
    try {
      await sql`select id from stores limit 1`.execute(db);
      return { status: 'ready' };
    } catch (err) {
      req.log.warn({ err }, 'Database readiness check failed');
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
  await app.register(publicStorefrontRoutes, { db });
  await app.register(publicAuthRoutes, { prefix: '/public', db });
  await app.register(observabilityRoutes, { prefix: '/public', db, ingestSecret: observabilityIngestSecret });
  await app.register(publicAnalyticsRoutes, { db });
  await app.register(publicContentRoutes, { db });
  await app.register(publicPolicyRoutes, { db });
  await app.register(themeCatalogueRoutes, { db });
  await app.register(publicPaymentRoutes, { db });
  await app.register(paymentWebhookRoutes, { db });
  await app.register(supportInboundWebhookRoutes, { db });
  await app.register(storefrontCartRoutes, { prefix: '/public', db });
  await app.register(publicForumRoutes, { db });
  await app.register(publicAppRoutes, { prefix:'/public/apps', db, appCredentialsEncryptionKey });

  await app.register(
    async (v1) => {
      v1.addHook('onRequest', async (req, reply) => {
        const header = req.headers.authorization;
        const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
        if (!token) return reply.code(401).send({ error: 'unauthenticated' });
        try {
          req.user = await verifyToken(token);
        } catch {
          return reply.code(401).send({ error: 'invalid_token' });
        }
      });
      await v1.register(meRoutes, { db });
      await v1.register(platformAdminRoutes, { db });
      await v1.register(supportLiveRoutes, { db });
      await v1.register(storeRoutes, { db });
      await v1.register(staffRoutes, { db });
      await v1.register(settingsRoutes, { db });
      await v1.register(shippingRoutes, { db });
      await v1.register(navigationRoutes, { db });
      await v1.register(policyRoutes, { db });
      await v1.register(storefrontManagementRoutes, { db });
      await v1.register(themeInstallationRoutes, { db });
      await v1.register(themeEditorRoutes, { db });
      await v1.register(storePaymentRoutes, { db });
      await v1.register(platformPaymentRoutes, { db });
      await v1.register(payoutRoutes, { db });
      await v1.register(contentRoutes, { db });
      await v1.register(marketingRoutes, { db, appCredentialsEncryptionKey, appPublicUrl });
      await v1.register(overviewRoutes, { db });
      await v1.register(analyticsRoutes, { db });
      await v1.register(productRoutes, { db });
      await v1.register(collectionRoutes, { db });
      await v1.register(customerRoutes, { db });
      await v1.register(orderRoutes, { db, appCredentialsEncryptionKey });
      await v1.register(forumRoutes, { db });
      await v1.register(snapbotRoutes, { db });
      await v1.register(appStoreRoutes, { db, appCredentialsEncryptionKey, appPublicUrl });
    },
    { prefix: '/v1' },
  );

  return app;
}
