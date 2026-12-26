import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { canStoreOperate } from '../subscriptions/access.js';

const cartItems = z.array(z.object({
  variantId: z.string().uuid().optional(),
  productHandle: z.string().trim().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
  quantity: z.number().int().min(1).max(99),
}).refine((item) => Boolean(item.variantId) !== Boolean(item.productHandle), 'Provide one variant or product handle.')).max(100);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sessionId(header: string | string[] | undefined) {
  return typeof header === 'string' && uuid.test(header) ? header : null;
}

export const storefrontCartRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:slug/cart', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    const session = sessionId(req.headers['x-snapshop-cart-session']);
    if (!session) return reply.code(400).send({ error: 'cart_session_required' });
    const store = await db.selectFrom('stores').select(['id']).where('slug', '=', slug).where('status', '=', 'active').executeTakeFirst();
    if (!store || !(await canStoreOperate(db, store.id))) return reply.code(404).send({ error: 'store_unavailable' });
    const result = await sql<{ line_key: string; quantity: number }>`
      select ci.line_key, ci.quantity
      from storefront_cart_items ci
      where ci.store_id = ${store.id}::uuid and ci.session_id = ${session}::uuid
        and exists (
          select 1 from products p
          where p.store_id = ci.store_id and p.status = 'active'
            and ((ci.variant_id is not null and exists (select 1 from product_variants v where v.id = ci.variant_id and v.store_id = p.store_id and v.product_id = p.id))
              or (ci.product_handle is not null and p.handle = ci.product_handle))
        )
      order by ci.updated_at asc`.execute(db);
    return { quantities: Object.fromEntries(result.rows.map((row) => [row.line_key, row.quantity])) };
  });

  app.put('/stores/:slug/cart', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    const session = sessionId(req.headers['x-snapshop-cart-session']);
    if (!session) return reply.code(400).send({ error: 'cart_session_required' });
    const items = Array.isArray(req.body)
      ? cartItems.parse(req.body)
      : z.object({ items: cartItems }).strict().parse(req.body).items;
    const store = await db.selectFrom('stores').select(['id']).where('slug', '=', slug).where('status', '=', 'active').executeTakeFirst();
    if (!store || !(await canStoreOperate(db, store.id))) return reply.code(404).send({ error: 'store_unavailable' });

    const variantIds = items.flatMap((item) => item.variantId ? [item.variantId] : []);
    const handles = items.flatMap((item) => item.productHandle ? [item.productHandle] : []);
    const products = await sql<{ variant_id: string | null; handle: string }>`
      select v.id::text as variant_id, p.handle
      from products p left join product_variants v on v.product_id = p.id and v.store_id = p.store_id
      where p.store_id = ${store.id}::uuid and p.status = 'active'
        and ((v.id = any(${variantIds}::uuid[])) or (p.handle = any(${handles}::text[])))`.execute(db);
    const normalized = new Map<string, { line_key: string; variant_id: string | null; product_handle: string | null; quantity: number }>();
    for (const item of items) {
      if (item.productHandle && products.rows.filter((row) => row.handle === item.productHandle).length !== 1) {
        return reply.code(400).send({ error: 'cart_has_unavailable_items' });
      }
      const product = item.variantId
        ? products.rows.find((row) => row.variant_id === item.variantId)
        : products.rows.find((row) => row.handle === item.productHandle);
      if (!product) return reply.code(400).send({ error: 'cart_has_unavailable_items' });
      const key = item.variantId ? `${product.handle}::${item.variantId}` : product.handle;
      const previous = normalized.get(key);
      const quantity = (previous?.quantity ?? 0) + item.quantity;
      if (quantity > 99) return reply.code(400).send({ error: 'cart_quantity_limit' });
      normalized.set(key, { line_key: key, variant_id: item.variantId ?? null, product_handle: item.productHandle ?? null, quantity });
    }

    await db.transaction().execute(async (trx) => {
      await trx.deleteFrom('storefront_cart_items').where('store_id', '=', store.id).where('session_id', '=', session).execute();
      if (normalized.size) await trx.insertInto('storefront_cart_items').values([...normalized.values()].map((item) => ({ store_id: store.id, session_id: session, ...item }))).execute();
    });
    return { quantities: Object.fromEntries([...normalized.values()].map((item) => [item.line_key, item.quantity])) };
  });
};
