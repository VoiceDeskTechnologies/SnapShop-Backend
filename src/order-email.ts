import type { Db } from './db/index.js';
import { credentialKey, decryptCredentials } from './app-credentials.js';

type TemplateBlock = { id: string; type: 'heading' | 'paragraph' | 'button' | 'divider'; text: string; align: 'left' | 'center' | 'right' };
export type OrderEmailKey = 'payment_confirmation' | 'order_fulfilled';
export type OrderEmailResult = { status: 'sent' | 'failed' | 'skipped'; messageId?: string; reason?: string };

const defaults: Record<OrderEmailKey, { subject: string; preview: string; blocks: TemplateBlock[] }> = {
  payment_confirmation: { subject: 'Payment received for order {{order.number}}', preview: 'Your payment has been confirmed.', blocks: [
    { id: 'heading', type: 'heading', text: 'Payment received', align: 'center' },
    { id: 'message', type: 'paragraph', text: 'We have received your payment for order {{order.number}}.', align: 'left' },
    { id: 'total', type: 'paragraph', text: 'Payment method: {{order.payment_method}} · Total: {{order.total}}', align: 'left' },
  ] },
  order_fulfilled: { subject: 'Your order {{order.number}} is on its way', preview: 'Your order has been fulfilled.', blocks: [
    { id: 'heading', type: 'heading', text: 'Your order is on its way', align: 'center' },
    { id: 'message', type: 'paragraph', text: 'Order {{order.number}} has shipped with {{fulfillment.tracking_company}}. Tracking number: {{fulfillment.tracking_number}}.', align: 'left' },
    { id: 'tracking', type: 'button', text: 'Track your shipment', align: 'center' },
  ] },
};

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const plain = (value: unknown) => typeof value === 'string' ? value : '';

export async function sendOrderEmail(db: Db, encryptionKey: string | undefined, input: {
  storeId: string; orderId: string; key: OrderEmailKey; idempotencyKey: string;
  fulfillment?: { trackingCompany: string | null; trackingNumber: string | null; trackingUrl: string | null };
}): Promise<OrderEmailResult> {
  const order = await db.selectFrom('orders as o').innerJoin('stores as s', 's.id', 'o.store_id')
    .select(['o.id', 'o.email', 'o.order_number', 'o.total_cents', 'o.currency', 'o.payment_method', 'o.first_name', 's.name as store_name'])
    .where('o.id', '=', input.orderId).where('o.store_id', '=', input.storeId).executeTakeFirst();
  if (!order?.email) return { status: 'skipped', reason: 'customer_email_missing' };

  const custom = await db.selectFrom('store_notification_templates').select(['subject', 'preview_text', 'content', 'enabled'])
    .where('store_id', '=', input.storeId).where('notification_key', '=', input.key).executeTakeFirst();
  if (custom && !custom.enabled) return { status: 'skipped', reason: 'template_disabled' };
  const fallback = defaults[input.key];
  const content = custom?.content;
  const blocks = Array.isArray(content) ? content.filter((block): block is TemplateBlock => Boolean(block) && typeof block === 'object' && ['heading', 'paragraph', 'button', 'divider'].includes(String((block as { type?: unknown }).type)) && typeof (block as { text?: unknown }).text === 'string') : fallback.blocks;

  const integration = await db.selectFrom('store_app_integrations as i').innerJoin('platform_apps as a', 'a.id', 'i.app_id')
    .innerJoin('store_app_installations as si', (join) => join.onRef('si.app_id', '=', 'a.id').onRef('si.store_id', '=', 'i.store_id'))
    .select(['i.encrypted_credentials', 'i.public_settings']).where('i.store_id', '=', input.storeId).where('i.provider', '=', 'resend').where('i.status', '=', 'connected')
    .where('a.slug', '=', 'snap-email-marketing').where('si.status', '=', 'installed').where('si.uninstalled_at', 'is', null).executeTakeFirst();
  if (!integration) return { status: 'skipped', reason: 'email_provider_not_connected' };

  let credentials: Record<string, string>;
  try { credentials = decryptCredentials(integration.encrypted_credentials, credentialKey(encryptionKey)); }
  catch { return { status: 'failed', reason: 'email_provider_credentials_unavailable' }; }
  const apiKey = credentials.apiKey;
  const fromEmail = plain(integration.public_settings.fromEmail);
  const fromName = plain(integration.public_settings.fromName);
  if (!apiKey || !fromEmail || !fromName) return { status: 'failed', reason: 'email_provider_sender_incomplete' };

  const currency = order.currency.trim().toUpperCase();
  const values: Record<string, string> = {
    'customer.first_name': plain(order.first_name), 'customer.email': order.email,
    'order.number': `#${order.order_number}`, 'order.total': `${(Number(order.total_cents) / 100).toFixed(2)} ${currency}`,
    'order.payment_method': plain(order.payment_method) || 'Online payment', 'store.name': order.store_name,
    'fulfillment.tracking_company': input.fulfillment?.trackingCompany ?? '',
    'fulfillment.tracking_number': input.fulfillment?.trackingNumber ?? '',
  };
  const interpolate = (text: string) => text.replace(/\{\{([a-z_.]+)\}\}/g, (_, key: string) => values[key] ?? '');
  const subject = interpolate(custom?.subject ?? fallback.subject).slice(0, 180);
  const preview = interpolate(custom?.preview_text ?? fallback.preview).slice(0, 240);
  const trackingUrl = input.fulfillment?.trackingUrl ?? '';
  const textParts: string[] = [];
  const htmlParts = blocks.map((block) => {
    if (block.type === 'divider') { textParts.push(''); return '<hr style="border:0;border-top:1px solid #e7e5e4;margin:24px 0"/>'; }
    const text = interpolate(block.text);
    if (block.type === 'button') {
      if (!trackingUrl) return '';
      textParts.push(`${text}: ${trackingUrl}`);
      return `<p style="text-align:center;margin:24px 0"><a href="${escapeHtml(trackingUrl)}" style="display:inline-block;background:#292929;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px">${escapeHtml(text)}</a></p>`;
    }
    textParts.push(text);
    const align = block.align === 'center' || block.align === 'right' ? block.align : 'left';
    const safe = escapeHtml(text).replace(/\n/g, '<br/>');
    return block.type === 'heading'
      ? `<h1 style="font-size:24px;line-height:1.3;text-align:${align};color:#202124">${safe}</h1>`
      : `<p style="font-size:15px;line-height:1.65;text-align:${align};color:#4b5563">${safe}</p>`;
  }).join('');
  const html = `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preview)}</div><main style="max-width:600px;margin:24px auto;padding:28px;font-family:Arial,sans-serif;color:#202124;background:#fff"><p style="text-align:center;font-weight:bold">${escapeHtml(order.store_name)}</p>${htmlParts}<hr style="border:0;border-top:1px solid #e7e5e4;margin-top:32px"/><p style="font-size:12px;color:#6b7280">Questions about your order? Reply to this email to contact ${escapeHtml(order.store_name)}.</p></main>`;

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'Idempotency-Key': input.idempotencyKey },
      body: JSON.stringify({ from: `${fromName} <${fromEmail}>`, to: [order.email], subject, html, text: textParts.join('\n\n') }),
      signal: AbortSignal.timeout(15000),
    });
    const result = await response.json().catch(() => ({})) as { id?: string };
    return response.ok && result.id ? { status: 'sent', messageId: result.id } : { status: 'failed', reason: `resend_http_${response.status}` };
  } catch { return { status: 'failed', reason: 'email_provider_unreachable' }; }
}
