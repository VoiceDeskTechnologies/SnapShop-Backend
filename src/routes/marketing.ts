import type { FastifyPluginAsync } from 'fastify';
import { createDecipheriv, createHmac } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { sql } from 'kysely';
import { audit, requireStore } from '../tenant.js';

const campaignBody = z.object({
  name: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(20000),
  template: z.enum(['editorial', 'product_launch', 'special_offer']).default('editorial'),
});
const campaignId = z.object({ campaignId: z.string().uuid() });

function credentialKey(value?: string): Buffer {
  if (!value) throw new Error('app_credentials_encryption_key_missing');
  const key = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error('app_credentials_encryption_key_invalid');
  return key;
}
function decryptCredentials(value: string, key: Buffer): Record<string, string> {
  const data = Buffer.from(value, 'base64');
  if (data.length < 29) throw new Error('invalid_encrypted_credentials');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')) as Record<string, string>;
}
function unsubscribeToken(storeId: string, customerId: string, key: Buffer) {
  const payload = Buffer.from(JSON.stringify({ storeId, customerId })).toString('base64url');
  const signature = createHmac('sha256', key).update(`snapshop-app-unsubscribe:${payload}`).digest('base64url');
  return `${payload}.${signature}`;
}
function escapeHtml(value: string) { return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!); }

export const marketingRoutes: FastifyPluginAsync<{ db: Db; appCredentialsEncryptionKey?: string; appPublicUrl?: string }> = async (app, { db, appCredentialsEncryptionKey, appPublicUrl }) => {
  const canManage = requireStore(db, 'marketing:write');
  app.get('/stores/:storeId/campaigns', { preHandler: canManage }, async (req) => {
    const items = await db.selectFrom('marketing_campaigns').selectAll()
      .where('store_id', '=', req.tenant!.storeId).orderBy('created_at', 'desc').execute();
    return { items };
  });
  app.post('/stores/:storeId/campaigns', { preHandler: canManage }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = campaignBody.parse(req.body);
    const campaign = await db.transaction().execute(async (trx) => {
      const row = await trx.insertInto('marketing_campaigns').values({ store_id: tenant.storeId, ...body })
        .returning('id').executeTakeFirstOrThrow();
      await audit(trx, tenant, 'campaign.created', 'campaign', row.id);
      return row;
    });
    return reply.code(201).send(campaign);
  });
  app.put('/stores/:storeId/campaigns/:campaignId', { preHandler: canManage }, async (req, reply) => {
    const tenant = req.tenant!;
    const { campaignId: id } = campaignId.parse(req.params);
    const owned = await db.selectFrom('marketing_campaigns').select('id').where('id', '=', id).where('store_id', '=', tenant.storeId).executeTakeFirst();
    if (!owned) return reply.code(404).send({ error: 'not_found' });
    const body = campaignBody.parse(req.body);
    const campaign = await db.transaction().execute(async (trx) => {
      const row = await trx.updateTable('marketing_campaigns').set({ ...body, updated_at: new Date() })
        .where('id', '=', id).where('store_id', '=', tenant.storeId).where('status', '!=', 'sent').returning('id').executeTakeFirst();
      if (row) await audit(trx, tenant, 'campaign.updated', 'campaign', id);
      return row;
    });
    if (!campaign) return reply.code(404).send({ error: 'not_found' });
    return campaign;
  });
  app.delete('/stores/:storeId/campaigns/:campaignId', { preHandler: canManage }, async (req, reply) => {
    const tenant = req.tenant!;
    const { campaignId: id } = campaignId.parse(req.params);
    const campaign = await db.transaction().execute(async (trx) => {
      const row = await trx.deleteFrom('marketing_campaigns').where('id', '=', id)
        .where('store_id', '=', tenant.storeId).where('status', '!=', 'sent').returning('id').executeTakeFirst();
      if (row) await audit(trx, tenant, 'campaign.deleted', 'campaign', id);
      return row;
    });
    if (!campaign) return reply.code(404).send({ error: 'not_found' });
    return reply.code(204).send();
  });

  app.post('/stores/:storeId/campaigns/:campaignId/send', { preHandler: canManage }, async (req, reply) => {
    const tenant = req.tenant!;
    const { campaignId: id } = campaignId.parse(req.params);
    const campaign = await db.selectFrom('marketing_campaigns').selectAll().where('id', '=', id).where('store_id', '=', tenant.storeId).executeTakeFirst();
    if (!campaign) return reply.code(404).send({ error: 'not_found' });
    if (campaign.status === 'sent') return reply.code(409).send({ error: 'campaign_already_sent' });
    const appProvider = await sql<{ app_id: string; encrypted_credentials: string; public_settings: Record<string, unknown> }>`
      select a.id as app_id, i.encrypted_credentials, i.public_settings from platform_apps a
      join store_app_installations inst on inst.app_id=a.id and inst.store_id=${tenant.storeId}::uuid and inst.uninstalled_at is null and inst.status='installed'
      join store_app_integrations i on i.app_id=a.id and i.store_id=inst.store_id and i.provider='resend' and i.status='connected'
      where a.slug='snap-email-marketing' limit 1`.execute(db);
    const integration = appProvider.rows[0];
    if (!integration) return reply.code(409).send({ error: 'email_provider_not_connected' });
    let credentials: Record<string, string>;
    let key: Buffer;
    try { key = credentialKey(appCredentialsEncryptionKey); credentials = decryptCredentials(integration.encrypted_credentials, key); }
    catch { return reply.code(503).send({ error: 'email_credentials_unavailable' }); }
    const recipients = await db.selectFrom('customers').select(['id', 'email']).where('store_id', '=', tenant.storeId).where('accepts_marketing', '=', true).where('email', 'is not', null).orderBy('created_at', 'asc').limit(501).execute();
    if (!recipients.length) return reply.code(409).send({ error: 'no_opted_in_email_recipients' });
    if (recipients.length > 500) return reply.code(413).send({ error: 'audience_too_large', maxRecipients: 500 });
    const store = await sql<{ name: string; slug: string; published: Record<string, unknown> | null }>`select s.name,s.slug,f.published from stores s join storefronts f on f.store_id=s.id where s.id=${tenant.storeId}::uuid`.execute(db);
    const brand = store.rows[0]!;
    const published = brand.published && typeof brand.published === 'object' ? brand.published : {};
    const logoImageId = typeof published.logoImageId === 'string' ? published.logoImageId : null;
    const sections = Array.isArray(published.sections) ? published.sections as {type?: string;enabled?: boolean;settings?:Record<string,unknown>}[] : [];
    const socials = sections.find((section) => section.type === 'socials' && section.enabled !== false);
    const profiles = String(socials?.settings?.items ?? '').split('\n').flatMap((line) => {
      const [platform, rawUrl] = line.split('|').map((item) => item.trim());
      if (!platform || !rawUrl || !/^(instagram|facebook|x|tiktok|youtube|pinterest)$/.test(platform.toLowerCase())) return [];
      try { const url = new URL(rawUrl); return url.protocol === 'https:' ? [{ platform: platform.toLowerCase(), url: url.toString() }] : []; } catch { return []; }
    });
    const baseUrl = (appPublicUrl ?? process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '');
    const shopUrl = `${baseUrl}/shop/${encodeURIComponent(brand.slug)}`;
    const logo = logoImageId ? `<img src="${shopUrl}/logo-image/${encodeURIComponent(logoImageId)}" alt="${escapeHtml(brand.name)}" style="display:block;max-width:190px;max-height:64px;margin:0 auto 18px;object-fit:contain"/>` : '';
    const headline = campaign.template === 'special_offer' ? 'A little something for you' : campaign.template === 'product_launch' ? 'Just landed' : campaign.name;
    const accent = campaign.template === 'special_offer' ? '#ed7957' : '#292522';
    const iconNames: Record<string,string> = { instagram:'instagram-new', facebook:'facebook-new', x:'x', tiktok:'tiktok', youtube:'youtube-play', pinterest:'pinterest' };
    const publicUrl = (appPublicUrl ?? process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '');
    const socialHtml = profiles.length ? `<div style="padding:22px 0 8px;text-align:center">${profiles.map(({platform,url})=>`<a href="${escapeHtml(url)}" aria-label="${platform}" style="display:inline-block;margin:0 7px"><img src="https://img.icons8.com/ios-filled/50/555555/${iconNames[platform]}.png" alt="${platform}" width="24" height="24" style="display:block;border:0"/></a>`).join('')}</div>` : '';
    const content = escapeHtml(campaign.body).replace(/\n/g, '<br/>');
    const recipientsErrors: string[] = [];
    const messageIds: string[] = [];
    for (let start = 0; start < recipients.length; start += 100) {
      const batch = recipients.slice(start, start + 100);
      const messages = batch.map((recipient) => {
        const unsubscribeUrl = `${publicUrl}/unsubscribe?token=${encodeURIComponent(unsubscribeToken(tenant.storeId, recipient.id, key))}`;
        return { from: `${String(integration.public_settings.fromName ?? '')} <${String(integration.public_settings.fromEmail ?? '')}>`, to: [recipient.email!], subject: campaign.subject,
          html: `<div style="margin:0;background:#f4f3f1;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#282522"><div style="max-width:600px;margin:0 auto;background:#fff;border:1px solid #e9e5e1;border-radius:16px;overflow:hidden"><div style="height:7px;background:${accent}"></div><div style="padding:34px 36px;text-align:center">${logo}<p style="margin:0 0 8px;color:#8c817a;font-size:11px;letter-spacing:2px;text-transform:uppercase">${escapeHtml(brand.name)}</p><h1 style="margin:0 0 22px;font-family:Georgia,serif;font-size:30px;line-height:1.2">${escapeHtml(headline)}</h1><div style="text-align:left;font-size:16px;line-height:1.8;color:#554f49">${content}</div><a href="${shopUrl}" style="display:inline-block;margin:26px auto 0;padding:14px 24px;border-radius:8px;background:${accent};color:#fff;text-decoration:none;font-size:14px;font-weight:bold">Explore the store</a>${socialHtml}<p style="margin:24px 0 0;font-size:12px;color:#8b8580">${escapeHtml(brand.name)}</p></div></div><p style="max-width:600px;margin:16px auto;text-align:center;font-size:11px;color:#8d8883">You received this email because you opted in to updates from ${escapeHtml(brand.name)}. <a href="${unsubscribeUrl}" style="color:#706861">Unsubscribe</a></p></div>`,
          headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } };
      });
      try {
        const response = await fetch('https://api.resend.com/emails/batch', { method: 'POST', headers: { authorization: `Bearer ${credentials.apiKey}`, 'content-type': 'application/json', 'Idempotency-Key': `snapshop-marketing-${campaign.id}-${start}` }, body: JSON.stringify(messages), signal: AbortSignal.timeout(30000) });
        const result = await response.json().catch(() => ({})) as { data?: { id?: string }[] };
        if (!response.ok) { recipientsErrors.push(`provider_${response.status}`); continue; }
        for (const item of result.data ?? []) if (item.id) messageIds.push(item.id);
        if ((result.data?.length ?? 0) !== batch.length) recipientsErrors.push('provider_partial_batch');
      } catch { recipientsErrors.push('provider_unreachable'); }
    }
    const sentAt = new Date();
    const status = recipientsErrors.length ? 'failed' : 'sent';
    await db.updateTable('marketing_campaigns').set({ status, sent_at: sentAt, sent_count: messageIds.length, updated_at: sentAt }).where('id', '=', id).where('store_id', '=', tenant.storeId).execute();
    await db.insertInto('store_app_events').values({ store_id: tenant.storeId, app_id: integration.app_id, event_type: status === 'sent' ? 'email.campaign.sent' : 'email.campaign.partial_failure', event_key: `marketing:${id}:${sentAt.getTime()}`, payload: { sent: messageIds.length, failed: recipientsErrors.length } }).execute();
    await audit(db, tenant, 'marketing.campaign.send', 'campaign', id, { sent: messageIds.length, failed: recipientsErrors.length });
    return status === 'sent' ? { status, sent: messageIds.length } : reply.code(502).send({ error: 'some_messages_failed', sent: messageIds.length, failed: recipientsErrors.length });
  });
};
