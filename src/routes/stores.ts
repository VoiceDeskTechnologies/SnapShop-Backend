import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { requireStore } from '../tenant.js';

const createStoreSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/)
    .optional(),
  currency: z.string().length(3).default('USD'),
  country: z.string().length(2).optional(),
  timezone: z.string().max(64).default('UTC'),
  address: z.object({ line1: z.string().max(200), line2: z.string().max(200), city: z.string().max(120), region: z.string().max(120), postal_code: z.string().max(32), country_code: z.string().length(2) }).optional().nullable(),
});

export function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
  return base.length >= 3 ? base : `${base || 'store'}-shop`;
}

export const storeRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.post('/stores', async (req, reply) => {
    const account = await db.selectFrom('platform_merchant_accounts').select('status').where('user_id', '=', req.user!.id).executeTakeFirst();
    if (account?.status === 'suspended') return reply.code(403).send({ error: 'merchant_suspended' });
    const registration = await sql<{ enabled: string }>`select value #>> '{}' as enabled from platform_settings where setting_key = 'registration.enabled'`.execute(db);
    if (registration.rows[0]?.enabled === 'false') return reply.code(403).send({ error: 'store_registration_disabled' });
    const body = createStoreSchema.parse(req.body);
    const slug = body.slug ?? slugify(body.name);
    const result = await sql<{ id: string }>`
      select app.create_store_for_user(${req.user!.id}::uuid, ${body.name}, ${slug}, ${body.currency},
        ${body.country ?? null}, ${body.timezone}, ${body.address ? JSON.stringify(body.address) : null}::jsonb) as id`.execute(db);
    return reply.code(201).send({ id: result.rows[0]!.id, slug });
  });

  app.get('/stores/:storeId', { preHandler: requireStore(db) }, async (req) => {
    const tenant = req.tenant!;
    const store = await db
      .selectFrom('stores')
      .select(['id', 'name', 'slug', 'currency', 'country', 'timezone', 'locale', 'status'])
      .where('id', '=', tenant.storeId)
      .executeTakeFirstOrThrow();
    const domains = await db
      .selectFrom('store_domains')
      .select(['hostname', 'is_primary', 'status'])
      .where('store_id', '=', tenant.storeId)
      .execute();
    return { store, domains, permissions: [...tenant.permissions].sort() };
  });
};
