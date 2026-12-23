import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore } from '../tenant.js';

const uuid = z.string().uuid();
const countryCodes = z.array(z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/)).max(250);
const zoneBody = z.object({ name: z.string().trim().min(1).max(120), countryCodes, regions: z.array(z.string().trim().min(1).max(120)).max(250), active: z.boolean() });
const rateBody = z.object({
  name: z.string().trim().min(1).max(120), rateType: z.enum(['flat', 'free', 'price', 'weight']), priceCents: z.number().int().min(0),
  minOrderCents: z.number().int().min(0).nullable(), maxOrderCents: z.number().int().min(0).nullable(),
  minWeightGrams: z.number().int().min(0).nullable(), maxWeightGrams: z.number().int().min(0).nullable(),
  deliveryEstimate: z.string().trim().max(200), active: z.boolean(),
}).refine((v) => v.maxOrderCents === null || v.minOrderCents === null || v.maxOrderCents >= v.minOrderCents, { path: ['maxOrderCents'], message: 'Maximum order amount must be at least the minimum.' })
  .refine((v) => v.maxWeightGrams === null || v.minWeightGrams === null || v.maxWeightGrams >= v.minWeightGrams, { path: ['maxWeightGrams'], message: 'Maximum weight must be at least the minimum.' });
const packageBody = z.object({ name: z.string().trim().min(1).max(120), packageType: z.enum(['box', 'envelope', 'soft_pack', 'other']), lengthMm: z.number().int().min(0).max(100000), widthMm: z.number().int().min(0).max(100000), heightMm: z.number().int().min(0).max(100000), weightGrams: z.number().int().min(0).max(1000000), isDefault: z.boolean(), active: z.boolean() });

export const shippingRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/shipping', { preHandler: requireStore(db, 'settings:read') }, async (req) => {
    const storeId = req.tenant!.storeId;
    const zones = await db.selectFrom('shipping_zones').selectAll().where('store_id', '=', storeId).orderBy('position').orderBy('created_at').execute();
    const rates = await db.selectFrom('shipping_rates').selectAll().where('store_id', '=', storeId).orderBy('position').orderBy('created_at').execute();
    const packages = await db.selectFrom('shipping_packages').selectAll().where('store_id', '=', storeId).orderBy('created_at').execute();
    const locations = await db.selectFrom('locations').select(['id', 'name', 'is_default']).where('store_id', '=', storeId).orderBy('is_default', 'desc').execute();
    return { zones: zones.map((zone) => ({ ...zone, rates: rates.filter((rate) => rate.zone_id === zone.id) })), packages, locations };
  });

  app.post('/stores/:storeId/shipping/zones', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const body = zoneBody.parse(req.body);
    if (body.active && body.countryCodes.length) {
      const activeZones = await db.selectFrom('shipping_zones').select(['id', 'country_codes']).where('store_id', '=', tenant.storeId).where('active', '=', true).execute();
      const overlap = activeZones.find((zone) => zone.country_codes.some((country) => body.countryCodes.includes(country)));
      if (overlap) return reply.code(409).send({ error: 'shipping_zone_conflict' });
    }
    const result = await db.insertInto('shipping_zones').values({ store_id: tenant.storeId, name: body.name, country_codes: body.countryCodes, regions: body.regions, active: body.active })
      .returning('id').executeTakeFirstOrThrow();
    await audit(db, tenant, 'shipping_zone.created', 'shipping_zone', result.id, { name: body.name });
    return reply.code(201).send({ id: result.id });
  });
  app.put('/stores/:storeId/shipping/zones/:zoneId', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { zoneId } = z.object({ zoneId: uuid }).parse(req.params); const body = zoneBody.parse(req.body);
    if (body.active && body.countryCodes.length) {
      const activeZones = await db.selectFrom('shipping_zones').select(['id', 'country_codes']).where('store_id', '=', tenant.storeId).where('active', '=', true).where('id', '!=', zoneId).execute();
      const overlap = activeZones.find((zone) => zone.country_codes.some((country) => body.countryCodes.includes(country)));
      if (overlap) return reply.code(409).send({ error: 'shipping_zone_conflict' });
    }
    const result = await db.updateTable('shipping_zones').set({ name: body.name, country_codes: body.countryCodes, regions: body.regions, active: body.active, updated_at: new Date() })
      .where('store_id', '=', tenant.storeId).where('id', '=', zoneId).returning('id').executeTakeFirst();
    if (!result) return reply.code(404).send({ error: 'not_found' });
    await audit(db, tenant, 'shipping_zone.updated', 'shipping_zone', zoneId, { active: body.active });
    return { ok: true };
  });
  app.delete('/stores/:storeId/shipping/zones/:zoneId', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { zoneId } = z.object({ zoneId: uuid }).parse(req.params);
    const result = await db.deleteFrom('shipping_zones').where('store_id', '=', tenant.storeId).where('id', '=', zoneId).returning('id').executeTakeFirst();
    if (!result) return reply.code(404).send({ error: 'not_found' });
    await audit(db, tenant, 'shipping_zone.deleted', 'shipping_zone', zoneId);
    return reply.code(204).send();
  });

  app.post('/stores/:storeId/shipping/zones/:zoneId/rates', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { zoneId } = z.object({ zoneId: uuid }).parse(req.params); const body = rateBody.parse(req.body);
    const zone = await db.selectFrom('shipping_zones').select('id').where('store_id', '=', tenant.storeId).where('id', '=', zoneId).executeTakeFirst();
    if (!zone) return reply.code(404).send({ error: 'not_found' });
    const result = await db.insertInto('shipping_rates').values({ store_id: tenant.storeId, zone_id: zoneId, name: body.name, rate_type: body.rateType, price_cents: body.rateType === 'free' ? 0 : body.priceCents, min_order_cents: body.minOrderCents, max_order_cents: body.maxOrderCents, min_weight_grams: body.minWeightGrams, max_weight_grams: body.maxWeightGrams, delivery_estimate: body.deliveryEstimate, active: body.active }).returning('id').executeTakeFirstOrThrow();
    await audit(db, tenant, 'shipping_rate.created', 'shipping_rate', result.id, { zoneId, rateType: body.rateType });
    return reply.code(201).send({ id: result.id });
  });
  app.put('/stores/:storeId/shipping/rates/:rateId', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { rateId } = z.object({ rateId: uuid }).parse(req.params); const body = rateBody.parse(req.body);
    const result = await db.updateTable('shipping_rates').set({ name: body.name, rate_type: body.rateType, price_cents: body.rateType === 'free' ? 0 : body.priceCents, min_order_cents: body.minOrderCents, max_order_cents: body.maxOrderCents, min_weight_grams: body.minWeightGrams, max_weight_grams: body.maxWeightGrams, delivery_estimate: body.deliveryEstimate, active: body.active, updated_at: new Date() }).where('store_id', '=', tenant.storeId).where('id', '=', rateId).returning('id').executeTakeFirst();
    if (!result) return reply.code(404).send({ error: 'not_found' });
    await audit(db, tenant, 'shipping_rate.updated', 'shipping_rate', rateId, { active: body.active });
    return { ok: true };
  });
  app.delete('/stores/:storeId/shipping/rates/:rateId', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { rateId } = z.object({ rateId: uuid }).parse(req.params);
    const result = await db.deleteFrom('shipping_rates').where('store_id', '=', tenant.storeId).where('id', '=', rateId).returning('id').executeTakeFirst();
    if (!result) return reply.code(404).send({ error: 'not_found' });
    await audit(db, tenant, 'shipping_rate.deleted', 'shipping_rate', rateId);
    return reply.code(204).send();
  });

  app.post('/stores/:storeId/shipping/packages', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const body = packageBody.parse(req.body);
    const result = await db.transaction().execute(async (trx) => {
      if (body.isDefault) await trx.updateTable('shipping_packages').set({ is_default: false }).where('store_id', '=', tenant.storeId).execute();
      return trx.insertInto('shipping_packages').values({ store_id: tenant.storeId, name: body.name, package_type: body.packageType, length_mm: body.lengthMm, width_mm: body.widthMm, height_mm: body.heightMm, weight_grams: body.weightGrams, is_default: body.isDefault, active: body.active }).returning('id').executeTakeFirstOrThrow();
    });
    await audit(db, tenant, 'shipping_package.created', 'shipping_package', result.id, { name: body.name });
    return reply.code(201).send({ id: result.id });
  });
  app.delete('/stores/:storeId/shipping/packages/:packageId', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { packageId } = z.object({ packageId: uuid }).parse(req.params);
    const result = await db.deleteFrom('shipping_packages').where('store_id', '=', tenant.storeId).where('id', '=', packageId).returning('id').executeTakeFirst();
    if (!result) return reply.code(404).send({ error: 'not_found' });
    await audit(db, tenant, 'shipping_package.deleted', 'shipping_package', packageId);
    return reply.code(204).send();
  });
};
