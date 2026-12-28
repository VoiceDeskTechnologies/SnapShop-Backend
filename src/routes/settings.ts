import { resolveTxt } from 'node:dns/promises';
import { domainToASCII } from 'node:url';
import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, hasPaidPlan, requireStore } from '../tenant.js';

const hostname = z.string().trim().transform((s) => domainToASCII(s.toLowerCase())).refine(
  (s) => s.length <= 253 && s.includes('.') && !s.endsWith('.snapshop.app') &&
    s.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)),
  'Enter a valid custom domain',
);
const uuid = z.string().uuid();
const storeSection = z.enum(['billing', 'payments', 'shipping', 'taxes', 'checkout', 'general', 'gift-cards', 'markets', 'brand', 'notifications', 'metafields', 'languages']);
const manualPaymentMethods = z.array(z.object({
  id: z.string().uuid(), kind: z.enum(['bank_transfer','custom']), bankCode: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(100), accountName: z.string().trim().max(120), accountNumber: z.string().trim().max(80),
  branch: z.string().trim().max(120), accountType: z.string().trim().max(60), routingCode: z.string().trim().max(80),
  instructions: z.string().trim().max(1000), enabled: z.boolean(),
})).max(30).refine((methods) => methods.every((method) => !method.enabled || (method.kind === 'bank_transfer' ? Boolean(method.accountName && method.accountNumber) : Boolean(method.name && method.instructions))), 'Complete active payment method details');
const configurationValues = z.record(
  z.union([z.literal('manualPaymentMethods'), z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)]),
  z.union([z.string().max(2000), z.boolean(), manualPaymentMethods]),
).refine((values) => Object.keys(values).length <= 40, 'Too many settings');
const contactBody = z.object({
  email: z.string().trim().email().max(254).nullable(),
  phone: z.string().trim().min(1).max(40).nullable(),
  address: z.string().trim().min(1).max(500).nullable(),
  showOnStorefront: z.boolean(),
});

export const settingsRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  const templateKey = z.string().regex(/^[a-z0-9_]{2,80}$/);
  const templateContent = z.array(z.object({
    id: z.string().regex(/^[a-z0-9_-]{1,40}$/),
    type: z.enum(['heading', 'paragraph', 'button', 'divider']),
    text: z.string().max(2000),
    align: z.enum(['left', 'center', 'right']).default('left'),
  }).strict()).max(30);
  app.get('/stores/:storeId/notification-templates', { preHandler: requireStore(db, 'settings:read') }, async (req) => {
    const rows = await sql<{ notification_key: string; subject: string; preview_text: string; content: unknown; enabled: boolean; updated_at: Date }>`
      select notification_key, subject, preview_text, content, enabled, updated_at
      from store_notification_templates where store_id = ${req.tenant!.storeId}::uuid order by notification_key
    `.execute(db);
    return { templates: rows.rows };
  });
  app.put('/stores/:storeId/notification-templates/:key', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { key } = z.object({ key: templateKey }).parse(req.params);
    const body = z.object({ subject: z.string().trim().min(1).max(180), previewText: z.string().max(240), content: templateContent, enabled: z.boolean() }).strict().parse(req.body);
    const saved = await sql<{ notification_key: string; subject: string; preview_text: string; content: unknown; enabled: boolean; updated_at: Date }>`
      insert into store_notification_templates (store_id, notification_key, subject, preview_text, content, enabled, updated_by)
      values (${tenant.storeId}::uuid, ${key}, ${body.subject}, ${body.previewText}, ${JSON.stringify(body.content)}::jsonb, ${body.enabled}, ${tenant.userId}::uuid)
      on conflict (store_id, notification_key) do update set subject = excluded.subject, preview_text = excluded.preview_text,
        content = excluded.content, enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = now()
      returning notification_key, subject, preview_text, content, enabled, updated_at
    `.execute(db);
    await audit(db, tenant, 'notification.template_updated', 'notification_template', key, { enabled: body.enabled });
    return reply.send({ template: saved.rows[0] });
  });
  app.delete('/stores/:storeId/notification-templates/:key', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { key } = z.object({ key: templateKey }).parse(req.params);
    await sql`delete from store_notification_templates where store_id = ${tenant.storeId}::uuid and notification_key = ${key}`.execute(db);
    await audit(db, tenant, 'notification.template_restored', 'notification_template', key);
    return reply.code(204).send();
  });
  app.get('/stores/:storeId/locations', { preHandler: requireStore(db, 'settings:read') }, async (req) => {
    const result = await sql<{ id: string; name: string; address: unknown; is_default: boolean; active: boolean }>`
      select id, name, address, is_default, active from locations
      where store_id = ${req.tenant!.storeId}::uuid order by is_default desc, created_at`.execute(db);
    return { locations: result.rows };
  });
  app.post('/stores/:storeId/locations', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = z.object({
      name: z.string().trim().min(1).max(120),
      address: z.object({ line1: z.string().max(200), line2: z.string().max(200), city: z.string().max(120), region: z.string().max(120), postalCode: z.string().max(32), countryCode: z.string().length(2) }),
      isDefault: z.boolean(),
      active: z.boolean(),
    }).refine((body) => body.active || !body.isDefault, { message: 'The default location must be active.' }).parse(req.body);
    const id = await db.transaction().execute(async (trx) => {
      if (body.isDefault) await sql`update locations set is_default = false where store_id = ${tenant.storeId}::uuid`.execute(trx);
      const inserted = await sql<{ id: string }>`insert into locations (store_id, name, address, is_default, active)
        values (${tenant.storeId}::uuid, ${body.name}, ${JSON.stringify(body.address)}::jsonb, ${body.isDefault}, ${body.active}) returning id`.execute(trx);
      await audit(trx, tenant, 'location.created', 'location', inserted.rows[0]!.id, { name: body.name });
      return inserted.rows[0]!.id;
    });
    return reply.code(201).send({ id });
  });
  app.put('/stores/:storeId/locations/:locationId', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const params = z.object({ locationId: uuid }).parse(req.params);
    const body = z.object({
      name: z.string().trim().min(1).max(120),
      address: z.object({ line1: z.string().max(200), line2: z.string().max(200), city: z.string().max(120), region: z.string().max(120), postalCode: z.string().max(32), countryCode: z.string().length(2) }),
      isDefault: z.boolean(),
      active: z.boolean(),
    }).refine((body) => body.active || !body.isDefault, { message: 'The default location must be active.' }).parse(req.body);
    const exists = await sql<{ id: string }>`select id from locations where id = ${params.locationId}::uuid and store_id = ${tenant.storeId}::uuid`.execute(db);
    if (!exists.rows[0]) return reply.code(404).send({ error: 'not_found' });
    const found = await db.transaction().execute(async (trx) => {
      if (body.isDefault) await sql`update locations set is_default = false where store_id = ${tenant.storeId}::uuid`.execute(trx);
      const updated = await sql<{ id: string }>`update locations set name = ${body.name}, address = ${JSON.stringify(body.address)}::jsonb,
        is_default = ${body.isDefault}, active = ${body.active}
        where id = ${params.locationId}::uuid and store_id = ${tenant.storeId}::uuid returning id`.execute(trx);
      if (updated.rows[0]) await audit(trx, tenant, 'location.updated', 'location', params.locationId, { name: body.name, active: body.active });
      return updated.rows.length > 0;
    });
    if (!found) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });
  app.get('/stores/:storeId/settings/:section', { preHandler: requireStore(db, 'settings:read') }, async (req, reply) => {
    const { section } = z.object({ section: storeSection }).parse(req.params);
    const result = await sql<{ settings: unknown; updated_at: Date }>`select settings, updated_at from store_configuration
      where store_id = ${req.tenant!.storeId}::uuid and section = ${section}`.execute(db);
    return reply.send({ section, values: result.rows[0]?.settings ?? {}, updatedAt: result.rows[0]?.updated_at ?? null });
  });
  app.put('/stores/:storeId/settings/:section', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const { section } = z.object({ section: storeSection }).parse(req.params);
    const body = z.object({ values: configurationValues }).parse(req.body);
    const tenant = req.tenant!;
    if (section === 'checkout') {
      for (const key of ['checkout_background_color', 'checkout_panel_color', 'checkout_accent_color', 'checkout_text_color']) {
        const value = body.values[key];
        if (value !== undefined && (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value))) return reply.code(400).send({ error: 'invalid_checkout_color' });
      }
      for (const [key, options] of [
        ['checkout_logo_position', ['left', 'center']],
        ['checkout_field_style', ['outline', 'filled']],
        ['checkout_font', ['theme', 'sans', 'serif']],
      ] as const) {
        const value = body.values[key];
        if (value !== undefined && !options.some(option => option === value)) return reply.code(400).send({ error: 'invalid_checkout_appearance' });
      }
      const banner = body.values.checkout_banner_url;
      if (banner && (typeof banner !== 'string' || banner.length > 2000 || !URL.canParse(banner) || new URL(banner).protocol !== 'https:')) return reply.code(400).send({ error: 'invalid_checkout_banner' });
      const width = body.values.checkout_logo_width;
      if (width !== undefined && (typeof width !== 'string' || !/^\d{1,3}$/.test(width) || Number(width) < 80 || Number(width) > 320)) return reply.code(400).send({ error: 'invalid_checkout_logo_width' });
    }
    if (Object.hasOwn(body.values, 'manualPaymentMethods')) {
      if (section !== 'payments' || !Array.isArray(body.values.manualPaymentMethods)) {
        return reply.code(400).send({ error: 'invalid_manual_payment_methods' });
      }
      const current = await sql<{ settings: Record<string, unknown> }>`select settings from store_configuration where store_id = ${tenant.storeId}::uuid and section = 'payments'`.execute(db);
      const previousMethods = Array.isArray(current.rows[0]?.settings?.manualPaymentMethods) ? current.rows[0]!.settings.manualPaymentMethods as { id: string; enabled: boolean; [key: string]: unknown }[] : [];
      const nextMethods = body.values.manualPaymentMethods as { id: string; enabled: boolean; [key: string]: unknown }[];
      const addsOrActivatesMethod = nextMethods.some((method) => {
        const previous = previousMethods.find((item) => item.id === method.id);
        return !previous || method.enabled && (!previous.enabled || JSON.stringify(previous) !== JSON.stringify(method));
      });
      if (addsOrActivatesMethod && !await hasPaidPlan(db, tenant.storeId)) {
        return reply.code(402).send({ error: 'plan_required' });
      }
    }
    await db.transaction().execute(async (trx) => {
      await sql`insert into store_configuration (store_id, section, settings)
        values (${tenant.storeId}::uuid, ${section}, ${JSON.stringify(body.values)}::jsonb)
        on conflict (store_id, section) do update set settings = excluded.settings, updated_at = now()`.execute(trx);
      await audit(trx, tenant, 'settings.section_updated', 'settings', tenant.storeId, { section, keys: Object.keys(body.values) });
    });
    return { ok: true };
  });
  app.get('/stores/:storeId/settings/contact', { preHandler: requireStore(db, 'settings:read') }, async (req) => {
    const contact = await db.selectFrom('store_contact_details').select(['email', 'phone', 'address', 'show_on_storefront'])
      .where('store_id', '=', req.tenant!.storeId).executeTakeFirst();
    return { contact: contact ?? { email: null, phone: null, address: null, show_on_storefront: false } };
  });
  app.put('/stores/:storeId/settings/contact', { preHandler: requireStore(db, 'settings:write') }, async (req) => {
    const tenant = req.tenant!;
    const body = contactBody.parse(req.body);
    const values = { email: body.email, phone: body.phone, address: body.address, show_on_storefront: body.showOnStorefront };
    await db.transaction().execute(async (trx) => {
      await trx.insertInto('store_contact_details').values({ store_id: tenant.storeId, ...values })
        .onConflict((conflict) => conflict.column('store_id').doUpdateSet({ ...values, updated_at: new Date() })).execute();
      await audit(trx, tenant, 'settings.contact_updated', 'store', tenant.storeId, { showOnStorefront: body.showOnStorefront });
    });
    return { ok: true };
  });

  app.patch('/stores/:storeId/settings', { preHandler: requireStore(db, 'settings:write') }, async (req) => {
    const tenant = req.tenant!;
    const body = z.object({
      name: z.string().trim().min(1).max(120),
      timezone: z.string().refine((value) => {
        try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
      }, 'Invalid timezone'),
      locale: z.string().max(35).refine((value) => {
        try { return Intl.getCanonicalLocales(value).length === 1; } catch { return false; }
      }, 'Invalid locale'),
      country: z.string().regex(/^[A-Za-z]{2}$/).transform((value) => value.toUpperCase()).optional(),
      currency: z.string().regex(/^[A-Za-z]{3}$/).transform((value) => value.toUpperCase()).optional(),
    }).parse(req.body);
    await db.transaction().execute(async (trx) => {
      await trx.updateTable('stores').set({
        name: body.name, timezone: body.timezone, locale: body.locale,
        ...(body.country === undefined ? {} : { country: body.country }),
        ...(body.currency === undefined ? {} : { currency: body.currency }),
      }).where('id', '=', tenant.storeId).execute();
      await audit(trx, tenant, 'settings.updated', 'store', tenant.storeId, { fields: Object.keys(body) });
    });
    return { ok: true };
  });

  app.get('/stores/:storeId/domains', { preHandler: requireStore(db, 'domains:write') }, async (req) => {
    const result = await sql<{ id: string; hostname: string; status: string; verification_token: string }>`
      select id, hostname, status, verification_token from store_domains where store_id = ${req.tenant!.storeId}::uuid order by created_at`.execute(db);
    return { domains: result.rows };
  });

  app.post('/stores/:storeId/domains', { preHandler: requireStore(db, 'domains:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = z.object({ hostname }).parse(req.body);
    const result = await db.transaction().execute(async (trx) => {
      const inserted = await sql<{ id: string }>`insert into store_domains (store_id, hostname) values (${tenant.storeId}::uuid, ${body.hostname}) returning id`.execute(trx);
      await audit(trx, tenant, 'domain.added', 'domain', inserted.rows[0]!.id, { hostname: body.hostname });
      return inserted.rows[0]!;
    });
    return reply.code(201).send(result);
  });

  app.post('/stores/:storeId/domains/:domainId/verify', { preHandler: requireStore(db, 'domains:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { domainId } = z.object({ domainId: uuid }).parse(req.params);
    const result = await sql<{ hostname: string; verification_token: string }>`
      select hostname, verification_token from store_domains where store_id = ${tenant.storeId}::uuid and id = ${domainId}::uuid`.execute(db);
    const domain = result.rows[0];
    if (!domain || domain.hostname.endsWith('.snapshop.app')) return reply.code(404).send({ error: 'not_found' });
    let records: string[][];
    try {
      records = await resolveTxt(`_snapshop-verification.${domain.hostname}`);
    } catch (error) {
      req.log.warn({ error }, 'DNS verification failed');
      return reply.code(422).send({ error: 'dns_verification_failed' });
    }
    if (!records.some((record) => record.join('') === `snapshop=${domain.verification_token}`)) {
      return reply.code(422).send({ error: 'dns_verification_failed' });
    }
    await db.transaction().execute(async (trx) => {
      await sql`update store_domains set status = 'verified', verified_at = now() where id = ${domainId}::uuid and store_id = ${tenant.storeId}::uuid`.execute(trx);
      await audit(trx, tenant, 'domain.ownership_verified', 'domain', domainId);
    });
    return { status: 'verified', hostingProvisioned: false };
  });
};
