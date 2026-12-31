import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';

const bodySchema = z.object({
  eventId: z.string().uuid(),
  message: z.string().trim().min(1).max(1000),
  stack: z.string().max(12000).optional(),
  route: z.string().trim().min(1).max(300),
  method: z.string().trim().max(12).default('CLIENT'),
  storeSlug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/).optional(),
  errorCode: z.string().max(120).optional(),
});
const scrub = (value: string) => value.replace(/\b(password|token|secret|authorization|api[_-]?key)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[redacted]');

export const observabilityRoutes: FastifyPluginAsync<{ db: Db; ingestSecret?: string }> = async (app, { db, ingestSecret }) => {
  app.post('/observability/errors', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    if (!ingestSecret || ingestSecret.length < 32) return reply.code(503).send({ error: 'observability_ingest_unavailable' });
    const timestamp = req.headers['x-snapshop-timestamp'];
    const supplied = req.headers['x-snapshop-signature'];
    if (typeof timestamp !== 'string' || !/^\d{10,13}$/.test(timestamp) || typeof supplied !== 'string') return reply.code(401).send({ error: 'invalid_signature' });
    const sentAt = Number(timestamp.length === 10 ? `${timestamp}000` : timestamp);
    if (Math.abs(Date.now() - sentAt) > 5 * 60_000) return reply.code(401).send({ error: 'expired_signature' });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_observability_event' });
    if (!req.rawBody) return reply.code(400).send({ error: 'invalid_observability_event' });
    const expected = createHmac('sha256', ingestSecret).update(timestamp + '.').update(req.rawBody).digest();
    let actual: Buffer;
    try { actual = Buffer.from(supplied, 'hex'); } catch { return reply.code(401).send({ error: 'invalid_signature' }); }
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return reply.code(401).send({ error: 'invalid_signature' });
    const event = parsed.data;
    const store = event.storeSlug ? await db.selectFrom('stores as s').innerJoin('organisations as o','o.id','s.organisation_id').innerJoin('profiles as p','p.id','o.owner_id')
      .select(['s.id','s.name','s.slug','p.email as merchant_email']).where('s.slug','=',event.storeSlug).executeTakeFirst() : undefined;
    const message = scrub(event.message);
    const errorCode = event.errorCode ?? 'NEXT_RUNTIME_ERROR';
    await db.insertInto('platform_error_logs').values({
      request_id: event.eventId, severity: 'error', source: store ? 'storefront' : 'frontend', store_id: store?.id ?? null,
      store_name: store?.name ?? null, store_slug: store?.slug ?? null, merchant_email: store?.merchant_email ?? null,
      method: event.method, route: event.route, status_code: null, error_code: errorCode,
      message: message.slice(0,1000), suggested_fix: 'Inspect the Next.js or browser error details and stack trace; reproduce the route in staging and fix the first KwikPages frame in the stack.',
      stack_trace: event.stack ? scrub(event.stack).slice(0,12000) : null, environment: process.env.NODE_ENV ?? 'unknown',
    }).execute();
    return reply.code(202).send({ accepted: true, eventId: event.eventId });
  });
};
