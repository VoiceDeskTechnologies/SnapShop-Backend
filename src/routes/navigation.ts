import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore } from '../tenant.js';

const uuid = z.string().uuid();
const itemSchema: z.ZodType<{
  id: string; label: string; href: string; type: 'home' | 'product' | 'collection' | 'category' | 'page' | 'blog' | 'article' | 'external' | 'custom'; children: unknown[];
}> = z.lazy(() => z.object({
  id: z.string().uuid(), label: z.string().trim().min(1).max(80), href: z.string().trim().min(1).max(500),
  type: z.enum(['home', 'product', 'collection', 'category', 'page', 'blog', 'article', 'external', 'custom']),
  children: z.array(itemSchema).max(100).default([]),
}).superRefine((item, context) => {
  if (item.type === 'external') {
    try { const url = new URL(item.href); if (!['http:', 'https:'].includes(url.protocol)) throw new Error(); }
    catch { context.addIssue({ code: 'custom', path: ['href'], message: 'Use a valid http or https URL.' }); }
  } else if (item.href.startsWith('//') || (!item.href.startsWith('/') && !item.href.startsWith('#'))) {
    context.addIssue({ code: 'custom', path: ['href'], message: 'Use a site path for internal menu links.' });
  }
}));
const menuBody = z.object({
  name: z.string().trim().min(1).max(80), location: z.enum(['main', 'footer', 'customer', 'mobile', 'custom']),
  items: z.array(itemSchema).max(100), isPrimary: z.boolean(),
}).superRefine((menu, context) => {
  const ids = new Set<string>(); let count = 0;
  const visit = (items: typeof menu.items, depth: number) => items.forEach((item) => {
    count += 1;
    if (depth > 2) context.addIssue({ code: 'custom', message: 'Menus can be nested up to two levels.' });
    if (ids.has(item.id)) context.addIssue({ code: 'custom', message: 'Menu item identifiers must be unique.' });
    ids.add(item.id); visit(item.children as typeof menu.items, depth + 1);
  });
  visit(menu.items, 0);
  if (count > 100) context.addIssue({ code: 'custom', message: 'A menu can contain up to 100 items.' });
});

export const navigationRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/navigation-menus', { preHandler: requireStore(db, 'settings:read') }, async (req) => {
    return { items: await db.selectFrom('store_navigation_menus').selectAll().where('store_id', '=', req.tenant!.storeId).orderBy('is_primary', 'desc').orderBy('created_at').execute() };
  });
  app.post('/stores/:storeId/navigation-menus', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const body = menuBody.parse(req.body);
    const id = await db.transaction().execute(async (trx) => {
      if (body.isPrimary) await trx.updateTable('store_navigation_menus').set({ is_primary: false }).where('store_id', '=', tenant.storeId).execute();
      const created = await trx.insertInto('store_navigation_menus').values({ store_id: tenant.storeId, name: body.name, location: body.location, items: JSON.stringify(body.items), is_primary: body.isPrimary }).returning('id').executeTakeFirstOrThrow();
      await audit(trx, tenant, 'navigation_menu.created', 'navigation_menu', created.id, { name: body.name });
      return created.id;
    });
    return reply.code(201).send({ id });
  });
  app.put('/stores/:storeId/navigation-menus/:menuId', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { menuId } = z.object({ menuId: uuid }).parse(req.params); const body = menuBody.parse(req.body);
    const updated = await db.transaction().execute(async (trx) => {
      if (body.isPrimary) await trx.updateTable('store_navigation_menus').set({ is_primary: false }).where('store_id', '=', tenant.storeId).execute();
      const menu = await trx.updateTable('store_navigation_menus').set({ name: body.name, location: body.location, items: JSON.stringify(body.items), is_primary: body.isPrimary, updated_at: new Date() })
        .where('store_id', '=', tenant.storeId).where('id', '=', menuId).returning('id').executeTakeFirst();
      if (menu) await audit(trx, tenant, 'navigation_menu.updated', 'navigation_menu', menuId, { name: body.name, items: body.items.length });
      return menu;
    });
    if (!updated) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });
  app.delete('/stores/:storeId/navigation-menus/:menuId', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { menuId } = z.object({ menuId: uuid }).parse(req.params);
    const deleted = await db.deleteFrom('store_navigation_menus').where('store_id', '=', tenant.storeId).where('id', '=', menuId).returning('id').executeTakeFirst();
    if (!deleted) return reply.code(404).send({ error: 'not_found' });
    await audit(db, tenant, 'navigation_menu.deleted', 'navigation_menu', menuId);
    return reply.code(204).send();
  });
};
