import { createHash, randomUUID } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import Stripe from 'stripe';
import type { Db } from '../db/index.js';
import { decrementInventory } from '../inventory.js';
import usStateTaxRates from '../data/us-sales-tax-states.json' with { type: 'json' };
import usLocalTaxRates from '../data/us-sales-tax-jurisdictions.json' with { type: 'json' };
import globalTaxRates from '../data/global-tax-rates.json' with { type: 'json' };
import { payPalAccessToken, payPalRequest, payPalRequestId, getPayPalConfig } from '../paypal.js';
import { audit, hasPaidPlan, requireStore, type Tenant } from '../tenant.js';
import { canStoreOperate } from '../subscriptions/access.js';
import { settlePayPalOrder, settleStripePayment } from '../payments/settlement.js';

const addressSchema = z.object({
  firstName: z.string().trim().min(1).max(120), lastName: z.string().trim().max(120).optional().default(''),
  email: z.string().trim().email().max(254), phone: z.string().trim().max(40).optional().default(''),
  address1: z.string().trim().max(200).optional().default(''), address2: z.string().trim().max(200).optional().default(''),
  company: z.string().trim().max(160).optional().default(''), city: z.string().trim().max(120).optional().default(''), region: z.string().trim().max(120).optional().default(''), county: z.string().trim().max(120).optional().default(''),
  postalCode: z.string().trim().max(32).optional().default(''), countryCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional().default(''),
  marketingConsent: z.boolean().optional().default(false),
});
const cartSchema = z.array(z.object({ variantId: z.string().uuid().optional(), productHandle: z.string().trim().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(), quantity: z.number().int().min(1).max(99) }).refine((item) => Boolean(item.variantId) !== Boolean(item.productHandle), 'Provide one variant or product handle.')).min(1).max(50);
const checkoutInput = z.object({ items: cartSchema, address: addressSchema, shippingRateId: z.string().uuid().nullable().optional(), discountCode: z.string().trim().max(40).optional().default(''), orderNote: z.string().trim().max(2000).optional().default(''), termsAccepted: z.boolean().optional().default(false) });
const manualOrderInput = checkoutInput.extend({ manualMethodId: z.string().uuid(), checkoutAttemptId: z.string().uuid().optional() });
type CheckoutInput = z.infer<typeof checkoutInput>;
type CheckoutLine = { variantId: string; productType: string; title: string; variantTitle: string; sku: string | null; quantity: number; unitPriceCents: number; weightGrams: number; available: number };
type Address = z.infer<typeof addressSchema>;

function money(cents: number) { return (cents / 100).toFixed(2); }
function emailName(name: string) { return name.slice(0, 120); }

interface CheckoutPreferences {
  contactMethod: 'email' | 'phone'; requireLastName: boolean; requireShippingAddress: boolean; companyField: boolean;
  orderNotes: boolean; marketingConsent: boolean; termsAcceptance: boolean; inventoryReservation: 'at_order' | 'at_payment'; accountRequirement: 'optional' | 'disabled';
  appearance: { showLogo: boolean; logoImageId: string | null; logoAlt: string; logoWidth: number; logoPosition?: 'left' | 'center'; bannerUrl?: string; fieldStyle?: 'outline' | 'filled'; font?: 'theme' | 'sans' | 'serif'; background: string; panel: string; accent: string; text: string };
}

async function getCheckoutPreferences(db: Db, storeId: string): Promise<CheckoutPreferences> {
  const [row, storefront] = await Promise.all([
    db.selectFrom('store_configuration').select('settings').where('store_id', '=', storeId).where('section', '=', 'checkout').executeTakeFirst(),
    db.selectFrom('storefronts').select('published').where('store_id', '=', storeId).executeTakeFirst(),
  ]);
  const values = row?.settings && typeof row.settings === 'object' ? row.settings as Record<string, unknown> : {};
  const published = storefront?.published && typeof storefront.published === 'object' ? storefront.published as Record<string, unknown> : {};
  const validColor = (key: string, fallback: string) => typeof values[key] === 'string' && /^#[0-9a-f]{6}$/i.test(values[key] as string) ? values[key] as string : fallback;
  const imageId = typeof published.logoImageId === 'string' && /^[0-9a-f-]{36}$/i.test(published.logoImageId) ? published.logoImageId : null;
  const flag = (key: string, fallback = false) => values[key] === undefined ? fallback : values[key] === true || values[key] === 'true';
  return {
    contactMethod: values.checkout_contact_method === 'phone' ? 'phone' : 'email',
    requireLastName: flag('checkout_require_last_name', true),
    requireShippingAddress: flag('checkout_require_shipping_address', true),
    companyField: flag('checkout_company_field'), orderNotes: flag('checkout_order_notes'),
    marketingConsent: flag('checkout_marketing_consent'), termsAcceptance: flag('checkout_terms_acceptance'),
    inventoryReservation: 'at_payment',
    accountRequirement: values.checkout_account_requirement === 'disabled' ? 'disabled' : 'optional',
    appearance: {
      logoPosition: values.checkout_logo_position === 'center' ? 'center' : 'left',
      bannerUrl: typeof values.checkout_banner_url === 'string' && URL.canParse(values.checkout_banner_url) && new URL(values.checkout_banner_url).protocol === 'https:' ? values.checkout_banner_url : undefined,
      fieldStyle: values.checkout_field_style === 'filled' ? 'filled' : 'outline',
      font: values.checkout_font === 'sans' || values.checkout_font === 'serif' ? values.checkout_font : 'theme',
      showLogo: flag('checkout_show_store_logo', true), logoImageId: imageId,
      logoAlt: typeof published.logoImageAlt === 'string' ? published.logoImageAlt.slice(0, 160) : '',
      logoWidth: Math.min(320, Math.max(80, Number(values.checkout_logo_width) || 180)),
      background: validColor('checkout_background_color', '#f5f5f4'), panel: validColor('checkout_panel_color', '#f1f1ef'),
      accent: validColor('checkout_accent_color', '#292929'), text: validColor('checkout_text_color', '#202124'),
    },
  };
}

async function calculateQuote(db: Db, storeSlug: string, input: CheckoutInput) {
  const store = await db.selectFrom('stores').select(['id', 'slug', 'name', 'currency', 'country', 'status']).where('slug', '=', storeSlug).where('status', '=', 'active').executeTakeFirst();
  if (!store) return { error: 'store_unavailable' as const };
  if (!(await canStoreOperate(db, store.id))) return { error: 'store_unavailable' as const };
  const preferences = await getCheckoutPreferences(db, store.id);
  if (preferences.requireLastName && !input.address.lastName) return { error: 'last_name_required' as const };
  if (preferences.contactMethod === 'phone' && !input.address.phone) return { error: 'phone_required' as const };
  const variants = await sql<{ id: string; handle: string; product_type: string; title: string; variant_title: string; sku: string | null; price_cents: string; weight_grams: number | null; available: number }>`
    select v.id::text as id, p.handle, p.product_type, p.title, v.title as variant_title, v.sku, v.price_cents::text,
      coalesce(v.weight_grams, 0)::int as weight_grams,
      case when p.product_type = 'digital' then 999999 else coalesce((select sum(i.available) from inventory_levels i where i.variant_id=v.id and i.store_id=p.store_id),0)::int end as available
    from product_variants v join products p on p.id=v.product_id and p.store_id=v.store_id
    where v.store_id=${store.id}::uuid and p.status='active' and (v.id = any(${input.items.flatMap((i) => i.variantId ? [i.variantId] : [])}::uuid[]) or p.handle = any(${input.items.flatMap((i) => i.productHandle ? [i.productHandle] : [])}::text[]))`.execute(db);
  const byId = new Map(variants.rows.map((line) => [line.id, line]));
  if (input.items.some((item) => item.variantId ? !byId.has(item.variantId) : variants.rows.filter((row) => row.handle === item.productHandle).length !== 1)) return { error: 'cart_has_unavailable_items' as const };
  const lines: CheckoutLine[] = input.items.map((item) => {
    const row = item.variantId ? byId.get(item.variantId)! : variants.rows.find((candidate) => candidate.handle === item.productHandle)!;
    return { variantId: row.id, productType: row.product_type, title: row.title, variantTitle: row.variant_title, sku: row.sku,
      quantity: item.quantity, unitPriceCents: Number(row.price_cents), weightGrams: row.weight_grams ?? 0, available: row.available };
  });
  if (lines.some((line) => line.productType === 'physical' && line.available < line.quantity)) return { error: 'insufficient_inventory' as const };
  const subtotal = lines.reduce((sum, line) => sum + line.unitPriceCents * line.quantity, 0);
  if (!Number.isSafeInteger(subtotal) || subtotal <= 0) return { error: 'invalid_order_total' as const };
  const physical = lines.some((line) => line.productType === 'physical');
  const requiresShippingAddress = physical || preferences.requireShippingAddress;
  if (requiresShippingAddress && (!input.address.address1 || !input.address.city || !input.address.countryCode)) return { error: 'shipping_address_required' as const };
  const country = input.address.countryCode || store.country?.trim().toUpperCase() || 'US';
  const zones = physical ? await db.selectFrom('shipping_zones').select(['id', 'country_codes', 'regions']).where('store_id', '=', store.id).where('active', '=', true).execute() : [];
  const zoneIds = zones.filter((zone) => zone.country_codes.includes(country) && (!zone.regions.length || !input.address.region || zone.regions.includes(input.address.region))).map((zone) => zone.id);
  let rates: { id: string; name: string; rate_type: string; price_cents: string; min_order_cents: string | null; max_order_cents: string | null; min_weight_grams: number | null; max_weight_grams: number | null; delivery_estimate: string }[] = [];
  if (physical && zoneIds.length) {
    const result = await sql<typeof rates[number]>`select id::text, name, rate_type, price_cents::text, min_order_cents::text, max_order_cents::text, min_weight_grams, max_weight_grams, delivery_estimate
      from shipping_rates where store_id=${store.id}::uuid and zone_id=any(${zoneIds}::uuid[]) and active=true order by position, name`.execute(db);
    const totalWeight = lines.reduce((sum, line) => sum + line.weightGrams * line.quantity, 0);
    rates = result.rows.filter((rate) => (rate.min_order_cents === null || subtotal >= Number(rate.min_order_cents)) && (rate.max_order_cents === null || subtotal <= Number(rate.max_order_cents))
      && (rate.min_weight_grams === null || totalWeight >= rate.min_weight_grams) && (rate.max_weight_grams === null || totalWeight <= rate.max_weight_grams));
  }
  if (physical && rates.length === 0) return { error: 'no_shipping_available' as const };
  const selected = input.shippingRateId ? rates.find((rate) => rate.id === input.shippingRateId) : null;
  if (input.shippingRateId && !selected) return { error: 'shipping_rate_unavailable' as const };
  const shippingCents = physical ? (selected ? (selected.rate_type === 'free' ? 0 : Number(selected.price_cents)) : 0) : 0;
  let discountCents = 0; let discountCode: string | null = null;
  if (input.discountCode) {
    const code = input.discountCode.toUpperCase();
    const discount = await db.selectFrom('discount_codes').selectAll().where('store_id', '=', store.id).where('code', '=', code).where('active', '=', true).executeTakeFirst();
    if (!discount || (discount.starts_at && discount.starts_at > new Date()) || (discount.expires_at && discount.expires_at <= new Date()) || (discount.usage_limit !== null && discount.usage_count >= discount.usage_limit) || subtotal < Number(discount.minimum_subtotal_cents) || (discount.currency && discount.currency !== store.currency.trim())) return { error: 'discount_code_invalid' as const };
    discountCents = discount.discount_type === 'percentage' ? Math.floor(subtotal * discount.value / 10000) : Math.min(subtotal, Number(discount.value));
    discountCode = code;
  }
  const taxSettingsResult = await db.selectFrom('store_configuration').select('settings').where('store_id', '=', store.id).where('section', '=', 'taxes').executeTakeFirst();
  const taxSettings = taxSettingsResult?.settings && typeof taxSettingsResult.settings === 'object' ? taxSettingsResult.settings as Record<string, unknown> : {};
  const rateText = typeof taxSettings.tax_rate_percent === 'string' ? taxSettings.tax_rate_percent : '0';
  const fallbackRatePercent = /^\d{1,2}(?:\.\d{1,3})?$/.test(rateText) ? Number(rateText) : 0;
  const taxCountries = typeof taxSettings.tax_country_codes === 'string' ? taxSettings.tax_country_codes.split(',').map((v) => v.trim().toUpperCase()).filter((v) => /^[A-Z]{2}$/.test(v)) : [];
  let jurisdictionRate = 0;
  let selectedCountry = false;
  try {
    const rules = JSON.parse(typeof taxSettings.tax_jurisdictions === 'string' ? taxSettings.tax_jurisdictions : '{}') as Record<string, { rate?: string; states?: Record<string, { rate?: string; counties?: string[] }> }>;
    const countryRule = rules[country];
    const hasRules = typeof taxSettings.tax_jurisdictions === 'string' && taxSettings.tax_jurisdictions.length > 0;
    selectedCountry = hasRules ? Boolean(countryRule) : taxCountries.length === 0 || taxCountries.includes(country);
    if (country === 'US') {
    const enteredRegion = input.address.region.trim();
    const stateKey = Object.keys(countryRule?.states ?? {}).find((key) => key.toUpperCase() === enteredRegion.toUpperCase() || ({ AL:'Alabama', AK:'Alaska', AZ:'Arizona', AR:'Arkansas', CA:'California', CO:'Colorado', CT:'Connecticut', DE:'Delaware', FL:'Florida', GA:'Georgia', HI:'Hawaii', ID:'Idaho', IL:'Illinois', IN:'Indiana', IA:'Iowa', KS:'Kansas', KY:'Kentucky', LA:'Louisiana', ME:'Maine', MD:'Maryland', MA:'Massachusetts', MI:'Michigan', MN:'Minnesota', MS:'Mississippi', MO:'Missouri', MT:'Montana', NE:'Nebraska', NV:'Nevada', NH:'New Hampshire', NJ:'New Jersey', NM:'New Mexico', NY:'New York', NC:'North Carolina', ND:'North Dakota', OH:'Ohio', OK:'Oklahoma', OR:'Oregon', PA:'Pennsylvania', RI:'Rhode Island', SC:'South Carolina', SD:'South Dakota', TN:'Tennessee', TX:'Texas', UT:'Utah', VT:'Vermont', VA:'Virginia', WA:'Washington', WV:'West Virginia', WI:'Wisconsin', WY:'Wyoming', DC:'District of Columbia' } as Record<string,string>)[key]?.toLowerCase() === enteredRegion.toLowerCase());
      const stateRule = stateKey ? countryRule?.states ? countryRule.states[stateKey] : selectedCountry ? {} : undefined : undefined;
      const statePublicRate = usStateTaxRates.find((row) => row.state === stateKey);
      selectedCountry = selectedCountry && Boolean(stateRule);
      if (stateRule && statePublicRate) {
        jurisdictionRate = statePublicRate.rate * 100;
        const county = input.address.county.trim().toLowerCase().replace(/\s+(county|parish|borough)$/i, '');
        const selectedCounties = Array.isArray(stateRule.counties) ? stateRule.counties : null;
        const local = county && (!selectedCounties || selectedCounties.some((name) => name.toLowerCase() === county))
          ? usLocalTaxRates.find((row) => row.state === stateKey && row.name.toLowerCase() === county)
          : undefined;
        jurisdictionRate += local ? local.rate * 100 : 0;
      }
    } else {
      const publicRate = globalTaxRates.countries.find((row) => row.iso2 === country)?.vat_rate;
      jurisdictionRate = typeof publicRate === 'number' ? publicRate : fallbackRatePercent;
    }
  } catch { /* Invalid optional jurisdiction settings fall back to the legacy rate. */ }
  const taxable = (taxSettings.tax_collection_enabled === true || taxSettings.tax_collection_enabled === 'true') && selectedCountry && jurisdictionRate > 0;
  const taxCents = taxable ? Math.round((subtotal - discountCents + shippingCents) * jurisdictionRate / 100) : 0;
  const totalCents = subtotal - discountCents + shippingCents + taxCents;
  return { store, lines, subtotalCents: subtotal, discountCents, discountCode, shippingCents, taxCents, taxRatePercent: taxable ? jurisdictionRate : 0, preferences, requiresShippingAddress,
    totalCents, currency: store.currency.trim().toUpperCase(), physical, rates: rates.map((rate) => ({ id: rate.id, name: rate.name, priceCents: rate.rate_type === 'free' ? 0 : Number(rate.price_cents), deliveryEstimate: rate.delivery_estimate })), selectedRate: selected ? { id: selected.id, name: selected.name } : null };
}

function toOrderItems(lines: CheckoutLine[]) {
  return lines.map((line) => ({ variant_id: line.variantId, title: line.variantTitle && line.variantTitle !== 'Default' ? `${line.title} · ${line.variantTitle}` : line.title,
    sku: line.sku, quantity: line.quantity, unit_price_cents: line.unitPriceCents }));
}

export const publicPaymentRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
  app.get('/public/tax-rates/us', async () => ({
    source: 'TaxLocus Open US Sales-Tax Dataset', snapshotDate: '2026-12-12', license: 'CC-BY-4.0',
    states: usStateTaxRates.map(({ state, rate, note, effective_date, retrieved_at }) => ({ state, rate, note, effectiveDate: effective_date, retrievedAt: retrieved_at })),
  }));
  app.get('/public/tax-rates/global', async () => ({
    source: 'TaxAtlas Global Tax Rates Dataset', snapshotDate: '2026-12-01', license: 'CC-BY-4.0',
    countries: globalTaxRates.countries.filter(({ iso2, vat_rate }) => /^[A-Z]{2}$/.test(iso2) && typeof vat_rate === 'number').map(({ iso2, vat_rate, last_reviewed }) => ({ countryCode: iso2, rate: vat_rate, lastReviewed: last_reviewed })),
  }));
  app.get('/public/tax-rates/us/:state', async (req, reply) => {
    const { state } = z.object({ state: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/) }).parse(req.params);
    const stateRate = usStateTaxRates.find((row) => row.state === state);
    if (!stateRate) return reply.code(404).send({ error: 'us_tax_state_unavailable' });
    const counties = usLocalTaxRates.filter((row) => row.state === state);
    return { source: 'TaxLocus Open US Sales-Tax Dataset', snapshotDate: '2026-12-12', state, stateRate: stateRate.rate, stateNote: stateRate.note, counties };
  });
  app.get('/public/stores/:slug/manual-payment-methods', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    const store = await db.selectFrom('stores').select(['id','currency']).where('slug', '=', slug).where('status', '=', 'active').executeTakeFirst();
    if (!store) return reply.code(404).send({ error: 'store_unavailable' });
    const row = await db.selectFrom('store_configuration').select('settings').where('store_id', '=', store.id).where('section', '=', 'payments').executeTakeFirst();
    const values = row?.settings && typeof row.settings === 'object' ? row.settings as Record<string, unknown> : {};
    const configured = Array.isArray(values.manualPaymentMethods) ? values.manualPaymentMethods : [];
    const methods = configured.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
      .filter((item) => item.enabled === true && typeof item.id === 'string' && typeof item.name === 'string' && item.name.trim() &&
        (item.kind === 'custom' ? typeof item.instructions === 'string' && item.instructions.trim() : typeof item.accountName === 'string' && item.accountName.trim() && typeof item.accountNumber === 'string' && item.accountNumber.trim()))
      .map((item) => ({ id: item.id, kind: item.kind === 'custom' ? 'custom' : 'bank_transfer', bankCode: String(item.bankCode ?? ''), name: String(item.name),
        accountName: String(item.accountName ?? ''), accountNumber: String(item.accountNumber ?? ''), branch: String(item.branch ?? ''), accountType: String(item.accountType ?? ''),
        routingCode: String(item.routingCode ?? ''), instructions: String(item.instructions ?? ''), currency: store.currency.trim().toUpperCase() }));
    return { methods };
  });

  app.post('/public/stores/:slug/manual-orders', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    const body = manualOrderInput.parse(req.body);
    const quote = await calculateQuote(db, slug, body);
    if ('error' in quote) return reply.code(quote.error === 'store_unavailable' ? 404 : 400).send({ error: quote.error });
    if (quote.physical && !quote.selectedRate) return reply.code(400).send({ error: 'shipping_rate_required' });
    if (quote.preferences.termsAcceptance && !body.termsAccepted) return reply.code(400).send({ error: 'terms_required' });
    const settingsRow = await db.selectFrom('store_configuration').select('settings').where('store_id', '=', quote.store.id).where('section', '=', 'payments').executeTakeFirst();
    const values = settingsRow?.settings && typeof settingsRow.settings === 'object' ? settingsRow.settings as Record<string, unknown> : {};
    const rawMethods = Array.isArray(values.manualPaymentMethods) ? values.manualPaymentMethods : [];
    const selected = rawMethods.find((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).id === body.manualMethodId && (item as Record<string, unknown>).enabled === true);
    if (!selected || typeof selected.name !== 'string' || !selected.name.trim() || (selected.kind === 'bank_transfer' && (!selected.accountName || !selected.accountNumber))) return reply.code(409).send({ error: 'manual_payment_unavailable' });
    const orderId = randomUUID();
    try {
      const created = await db.transaction().execute(async (trx) => {
        const attempt = body.checkoutAttemptId;
        const fingerprint = attempt ? createHash('sha256').update(JSON.stringify(body)).digest('hex') : null;
        if (attempt) {
          // Serialize simultaneous retries before allocating a customer or order number.
          await sql`select pg_advisory_xact_lock(hashtextextended(${quote.store.id + ':' + attempt}, 0))`.execute(trx);
          const previous = await sql<{ id: string; order_number: number; payment_details: Record<string, unknown> }>`
            select id, order_number, payment_details from orders
            where store_id = ${quote.store.id}::uuid and payment_details->>'checkoutAttemptId' = ${attempt}
            limit 1`.execute(trx);
          const row = previous.rows[0];
          if (row) {
            const { checkoutAttemptId, requestFingerprint, ...methodDetails } = row.payment_details;
            if (requestFingerprint !== fingerprint) return null;
            return { orderId: row.id, orderNumber: Number(row.order_number), methodDetails, replay: true };
          }
        }
        const number = await sql<{ order_number: number }>`select app.next_order_number(${quote.store.id}::uuid) as order_number`.execute(trx);
        const marketingConsent = quote.preferences.marketingConsent && body.address.marketingConsent;
        const customer = await sql<{ id: string }>`insert into customers (store_id,email,first_name,last_name,phone,accepts_marketing)
          values (${quote.store.id}::uuid,${body.address.email.toLowerCase()},${body.address.firstName},${body.address.lastName || null},${body.address.phone || null},${marketingConsent})
          on conflict (store_id,lower(email)) where email is not null do update set first_name=excluded.first_name,last_name=excluded.last_name,phone=excluded.phone,
          accepts_marketing=customers.accepts_marketing or excluded.accepts_marketing,updated_at=now() returning id`.execute(trx);
        const methodDetails = { kind: selected.kind === 'custom' ? 'custom' : 'bank_transfer', bankCode: String(selected.bankCode ?? ''), name: String(selected.name),
          accountName: String(selected.accountName ?? ''), accountNumber: String(selected.accountNumber ?? ''), branch: String(selected.branch ?? ''), accountType: String(selected.accountType ?? ''),
          routingCode: String(selected.routingCode ?? ''), instructions: String(selected.instructions ?? ''), currency: quote.currency };
        await trx.insertInto('orders').values({ id: orderId, store_id: quote.store.id, order_number: Number(number.rows[0]!.order_number), customer_id: customer.rows[0]!.id, email: body.address.email.toLowerCase(), currency: quote.currency,
          subtotal_cents: quote.subtotalCents, discount_cents: quote.discountCents, shipping_cents: quote.shippingCents, tax_cents: quote.taxCents, total_cents: quote.totalCents,
          payment_status: 'pending', payment_method: String(selected.name), payment_details: attempt ? { ...methodDetails, checkoutAttemptId: attempt, requestFingerprint: fingerprint } : methodDetails, fulfilment_status: 'unfulfilled', status: 'open', first_name: body.address.firstName, last_name: body.address.lastName || null, phone: body.address.phone || null,
        shipping_address: quote.requiresShippingAddress ? { address1: body.address.address1, address2: body.address.address2, ...(quote.preferences.companyField && body.address.company ? { company: body.address.company } : {}), city: body.address.city, region: body.address.region, county: body.address.county, postalCode: body.address.postalCode, countryCode: body.address.countryCode || quote.store.country?.trim().toUpperCase() || 'US', selectedRateName: quote.selectedRate?.name ?? null } : null,
          customer_note: quote.preferences.orderNotes ? body.orderNote || null : null, terms_accepted_at: quote.preferences.termsAcceptance && body.termsAccepted ? new Date() : null, discount_code: quote.discountCode }).execute();
        await trx.insertInto('order_items').values(toOrderItems(quote.lines).map((line) => ({ ...line, store_id: quote.store.id, order_id: orderId }))).execute();
        return { orderId, orderNumber: Number(number.rows[0]!.order_number), methodDetails, replay: false };
      });
      if (!created) return reply.code(409).send({ error: 'checkout_attempt_conflict' });
      return reply.code(created.replay ? 200 : 201).send({ ok: true, orderId: created.orderId, orderNumber: created.orderNumber, paymentMethod: created.methodDetails });
    } catch (error) { req.log.error({ err: error }, 'Unable to create manual payment order'); return reply.code(500).send({ error: 'order_record_failed' }); }
  });

  app.get('/public/stores/:slug/checkout-settings', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    const store = await db.selectFrom('stores').select('id').where('slug', '=', slug).where('status', '=', 'active').executeTakeFirst();
    if (!store) return reply.code(404).send({ error: 'store_unavailable' });
    const [preferences, termsPolicy] = await Promise.all([
      getCheckoutPreferences(db, store.id),
      db.selectFrom('store_policies').select(['handle', 'published_title as title']).where('store_id', '=', store.id).where('kind', '=', 'terms').where('published_at', 'is not', null).executeTakeFirst(),
    ]);
    return { ...preferences, termsPolicy: termsPolicy ? { ...termsPolicy, title: termsPolicy.title ?? 'Terms of service' } : null };
  });

  app.post('/public/stores/:slug/checkout-requirements', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    const { items } = z.object({ items: cartSchema }).parse(req.body);
    const store = await db.selectFrom('stores').select('id').where('slug', '=', slug).where('status', '=', 'active').executeTakeFirst();
    if (!store) return reply.code(404).send({ error: 'store_unavailable' });
    const productRows = await sql<{ id: string; handle: string; product_type: string }>`select v.id::text as id, p.handle, p.product_type from product_variants v join products p on p.id=v.product_id and p.store_id=v.store_id where v.store_id=${store.id}::uuid and p.status='active' and (v.id=any(${items.flatMap((item) => item.variantId ? [item.variantId] : [])}::uuid[]) or p.handle=any(${items.flatMap((item) => item.productHandle ? [item.productHandle] : [])}::text[]))`.execute(db);
    if (items.some((item) => item.variantId ? !productRows.rows.some((row) => row.id === item.variantId) : productRows.rows.filter((row) => row.handle === item.productHandle).length !== 1)) return reply.code(400).send({ error: 'cart_has_unavailable_items' });
    const preferences = await getCheckoutPreferences(db, store.id);
    return { requiresShippingAddress: preferences.requireShippingAddress || productRows.rows.some((row) => row.product_type === 'physical') };
  });

  app.get('/public/billing/plans', async () => {
    const plans = await db.selectFrom('platform_subscription_plans as p')
      .leftJoin('platform_plan_entitlements as e', 'e.plan_id', 'p.id')
      .select(['p.id', 'p.slug', 'p.name', 'p.monthly_price_cents', 'p.annual_price_cents', 'p.currency', 'p.features', 'e.store_limit', 'e.staff_limit', 'e.monthly_ai_credits'])
      .where('p.active', '=', true).where('p.slug', '!=', 'enterprise').orderBy('p.monthly_price_cents').execute();
      return { plans: plans.map((plan) => {
        const features = (Array.isArray(plan.features) ? plan.features : []).filter((feature) => typeof feature === 'string' && !/(?:ai credits|staff accounts?|stores?)/i.test(feature));
        if (plan.store_limit !== null) features.unshift(`${plan.store_limit === 1 ? 'One' : `Up to ${plan.store_limit}`} online ${plan.store_limit === 1 ? 'store' : 'stores'}`);
        if (plan.staff_limit !== null) features.push(`Up to ${plan.staff_limit} staff accounts`);
        features.push(plan.monthly_ai_credits === null ? 'SnapBot AI not included' : `${Number(plan.monthly_ai_credits).toLocaleString()} monthly SnapBot AI credits`);
        return { ...plan, monthly_price_cents: Number(plan.monthly_price_cents), annual_price_cents: Number(plan.annual_price_cents), features };
      }) };
  });

  app.post('/public/stores/:slug/checkout/quote', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    const body = checkoutInput.parse(req.body);
    const quote = await calculateQuote(db, slug, body);
    if ('error' in quote) return reply.code(quote.error === 'store_unavailable' ? 404 : 400).send({ error: quote.error });
    return { currency: quote.currency, subtotalCents: quote.subtotalCents, discountCents: quote.discountCents, discountCode: quote.discountCode,
      shippingCents: quote.shippingCents, taxCents: quote.taxCents, taxRatePercent: quote.taxRatePercent, totalCents: quote.totalCents,
      shippingRates: quote.rates, selectedShippingRate: quote.selectedRate, lines: quote.lines.map(({ variantId, title, variantTitle, quantity, unitPriceCents }) => ({ variantId, title, variantTitle, quantity, unitPriceCents })) };
  });

  app.get('/public/stores/:slug/stripe', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    if (!stripe || !process.env.STRIPE_PUBLISHABLE_KEY) return reply.code(503).send({ error: 'stripe_unavailable' });
    const store = await db.selectFrom('stores').select('id').where('slug', '=', slug).where('status', '=', 'active').executeTakeFirst();
    if (!store) return reply.code(404).send({ error: 'store_unavailable' });
    const account = await db.selectFrom('store_stripe_accounts').select(['account_id','enabled_for_checkout','charges_enabled','details_submitted']).where('store_id', '=', store.id).executeTakeFirst();
    if (!account?.enabled_for_checkout || !account.charges_enabled || !account.details_submitted) return reply.code(404).send({ error: 'stripe_unavailable' });
    return { publishableKey: process.env.STRIPE_PUBLISHABLE_KEY, accountId: account.account_id, currency: (await db.selectFrom('stores').select('currency').where('id', '=', store.id).executeTakeFirstOrThrow()).currency.trim().toLowerCase() };
  });

  app.post('/public/stores/:slug/stripe/payment-intents', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    if (!stripe) return reply.code(503).send({ error: 'stripe_unavailable' });
    const body = checkoutInput.parse(req.body);
    const quote = await calculateQuote(db, slug, body);
    if ('error' in quote) return reply.code(quote.error === 'store_unavailable' ? 404 : 400).send({ error: quote.error });
    if (quote.physical && !quote.selectedRate) return reply.code(400).send({ error: 'shipping_rate_required' });
    if (quote.preferences.termsAcceptance && !body.termsAccepted) return reply.code(400).send({ error: 'terms_required' });
    const account = await db.selectFrom('store_stripe_accounts').select(['account_id','enabled_for_checkout','charges_enabled','details_submitted']).where('store_id', '=', quote.store.id).executeTakeFirst();
    if (!account?.enabled_for_checkout || !account.charges_enabled || !account.details_submitted) return reply.code(409).send({ error: 'stripe_unavailable' });
    const orderId = randomUUID();
    let intent: Stripe.PaymentIntent;
    try {
      intent = await stripe.paymentIntents.create({ amount: quote.totalCents, currency: quote.currency.toLowerCase(), automatic_payment_methods: { enabled: true }, receipt_email: body.address.email,
        description: `${quote.lines.length} item${quote.lines.length === 1 ? '' : 's'} from ${quote.store.name}`.slice(0, 200), metadata: { snapshop_store_id: quote.store.id, snapshop_order_id: orderId } }, { stripeAccount: account.account_id, idempotencyKey: orderId });
    } catch (error) { req.log.error({ err: error }, 'Unable to create Stripe storefront payment'); return reply.code(502).send({ error: 'stripe_payment_creation_failed' }); }
    try {
      await db.transaction().execute(async (trx) => {
        const number = await sql<{ order_number: number }>`select app.next_order_number(${quote.store.id}::uuid) as order_number`.execute(trx);
        const marketingConsent = quote.preferences.marketingConsent && body.address.marketingConsent;
        const customer = await sql<{ id: string }>`insert into customers (store_id,email,first_name,last_name,phone,accepts_marketing)
          values (${quote.store.id}::uuid,${body.address.email.toLowerCase()},${body.address.firstName},${body.address.lastName || null},${body.address.phone || null},${marketingConsent})
          on conflict (store_id,lower(email)) where email is not null do update set first_name=excluded.first_name,last_name=excluded.last_name,phone=excluded.phone,
          accepts_marketing=customers.accepts_marketing or excluded.accepts_marketing,updated_at=now() returning id`.execute(trx);
        await trx.insertInto('orders').values({ id: orderId, store_id: quote.store.id, order_number: Number(number.rows[0]!.order_number), customer_id: customer.rows[0]!.id, email: body.address.email.toLowerCase(), currency: quote.currency,
          subtotal_cents: quote.subtotalCents, discount_cents: quote.discountCents, shipping_cents: quote.shippingCents, tax_cents: quote.taxCents, total_cents: quote.totalCents,
          payment_status: 'pending', fulfilment_status: 'unfulfilled', status: 'open', first_name: body.address.firstName, last_name: body.address.lastName || null, phone: body.address.phone || null,
          shipping_address: quote.requiresShippingAddress ? { address1: body.address.address1, address2: body.address.address2, ...(quote.preferences.companyField && body.address.company ? { company: body.address.company } : {}), city: body.address.city, region: body.address.region, county: body.address.county, postalCode: body.address.postalCode, countryCode: body.address.countryCode || quote.store.country?.trim().toUpperCase() || 'US', selectedRateName: quote.selectedRate?.name ?? null } : null,
          customer_note: quote.preferences.orderNotes ? body.orderNote || null : null, terms_accepted_at: quote.preferences.termsAcceptance && body.termsAccepted ? new Date() : null, discount_code: quote.discountCode }).execute();
        await trx.insertInto('order_items').values(toOrderItems(quote.lines).map((line) => ({ ...line, store_id: quote.store.id, order_id: orderId }))).execute();
        await trx.insertInto('stripe_store_payments').values({ store_id: quote.store.id, order_id: orderId, payment_intent_id: intent.id, amount_cents: quote.totalCents, currency: quote.currency, status: 'created', metadata: { inventoryReservation: quote.preferences.inventoryReservation, inventoryLines: quote.lines.filter((line) => line.productType === 'physical').map((line) => ({ variantId: line.variantId, quantity: line.quantity })) } }).execute();
      });
    } catch (error) {
      req.log.error({ err: error }, 'Unable to record pending Stripe checkout order');
      try { await stripe.paymentIntents.cancel(intent.id, {}, { stripeAccount: account.account_id }); } catch { /* expire orphan payment attempt */ }
      return reply.code(500).send({ error: 'order_record_failed' });
    }
    return reply.code(201).send({ paymentId: intent.id, clientSecret: intent.client_secret, publishableKey: process.env.STRIPE_PUBLISHABLE_KEY, accountId: account.account_id });
  });

  app.post('/public/stores/:slug/stripe/payment-intents/:paymentId/confirm', async (req, reply) => {
    const { slug, paymentId } = z.object({ slug: z.string().max(100), paymentId: z.string().regex(/^pi_[A-Za-z0-9]+$/) }).parse(req.params);
    if (!stripe) return reply.code(503).send({ error: 'stripe_unavailable' });
    const store = await db.selectFrom('stores').select('id').where('slug', '=', slug).where('status', '=', 'active').executeTakeFirst();
    if (!store) return reply.code(404).send({ error: 'store_unavailable' });
    const payment = await db.selectFrom('stripe_store_payments').selectAll().where('store_id', '=', store.id).where('payment_intent_id', '=', paymentId).executeTakeFirst();
    if (!payment) return reply.code(404).send({ error: 'payment_not_found' });
    if (payment.status === 'succeeded') {
      const order = await db.selectFrom('orders').select('order_number').where('id', '=', payment.order_id).executeTakeFirst();
      return { ok: true, orderId: payment.order_id, orderNumber: order?.order_number };
    }
    const account = await db.selectFrom('store_stripe_accounts').select('account_id').where('store_id', '=', store.id).executeTakeFirst();
    if (!account) return reply.code(409).send({ error: 'stripe_account_not_connected' });
    let intent: Stripe.PaymentIntent;
    try { intent = await stripe.paymentIntents.retrieve(paymentId, { expand: ['latest_charge'] }, { stripeAccount: account.account_id }); }
    catch (error) { req.log.error({ err: error }, 'Unable to verify Stripe payment'); return reply.code(502).send({ error: 'payment_verification_failed' }); }
    if (intent.status !== 'succeeded' || intent.amount_received !== Number(payment.amount_cents) || intent.currency.toUpperCase() !== payment.currency.trim().toUpperCase()) return reply.code(402).send({ error: 'payment_not_completed' });
    const completion = await settleStripePayment(db, { paymentIntentId: intent.id, connectedAccountId: account.account_id, amountReceived: intent.amount_received, currency: intent.currency });
    if (!completion.ok) return reply.code(completion.error === 'payment_not_found' ? 404 : 409).send({ error: completion.error });
    return { ok: true, orderId: completion.orderId, orderNumber: completion.orderNumber, inventoryWarning: completion.inventoryWarning };
  });

  app.get('/public/stores/:slug/paypal', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    const config = getPayPalConfig();
    if (!config) return reply.code(503).send({ error: 'paypal_not_configured' });
    const store = await db.selectFrom('stores').innerJoin('storefronts','storefronts.store_id','stores.id').select(['stores.id','stores.currency',sql<boolean>`coalesce((storefronts.published #>> '{cartSettings,showPayPalCheckout}')::boolean, false)`.as('paypal_enabled_in_theme')]).where('stores.slug','=',slug).where('stores.status','=','active').executeTakeFirst();
    if (!store) return reply.code(404).send({ error: 'store_unavailable' });
    if (!store.paypal_enabled_in_theme) return reply.code(404).send({ error: 'paypal_unavailable' });
    const account = await db.selectFrom('store_paypal_accounts').select(['merchant_id','status','payments_receivable','primary_email_confirmed','enabled_for_checkout']).where('store_id','=',store.id).executeTakeFirst();
    if (!account?.merchant_id || account.status !== 'connected' || !account.payments_receivable || !account.primary_email_confirmed || !account.enabled_for_checkout) return reply.code(404).send({ error: 'paypal_unavailable' });
    let clientToken: string | null = null;
    try {
      const token = await payPalRequest<{ client_token?: string }>(config, '/v1/identity/generate-token', { method: 'POST', body: {}, merchantId: account.merchant_id });
      clientToken = token.client_token ?? null;
    } catch (error) { req.log.warn({ err: error }, 'PayPal card fields are unavailable; regular PayPal checkout remains enabled'); }
    return { clientId: config.clientId, merchantId: account.merchant_id, currency: store.currency.trim().toUpperCase(), sdkUrl: 'https://www.paypal.com/sdk/js', clientToken, attributionId: config.attributionId || null };
  });

  app.post('/public/stores/:slug/paypal/orders', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().max(100) }).parse(req.params);
    const body = checkoutInput.parse(req.body);
    const quote = await calculateQuote(db, slug, body);
    if ('error' in quote) return reply.code(quote.error === 'store_unavailable' ? 404 : 400).send({ error: quote.error });
    if (quote.physical && !quote.selectedRate) return reply.code(400).send({ error: 'shipping_rate_required' });
    if (quote.preferences.termsAcceptance && !body.termsAccepted) return reply.code(400).send({ error: 'terms_required' });
    if (quote.totalCents <= 0) return reply.code(400).send({ error: 'invalid_order_total' });
    const storefrontPayPal = await sql<{ enabled: boolean }>`select coalesce((published #>> '{cartSettings,showPayPalCheckout}')::boolean, false) as enabled from storefronts where store_id = ${quote.store.id}::uuid`.execute(db).then((result) => result.rows[0]);
    if (!storefrontPayPal?.enabled) return reply.code(409).send({ error: 'paypal_unavailable' });
    const account = await db.selectFrom('store_paypal_accounts').select(['merchant_id','status','payments_receivable','primary_email_confirmed','enabled_for_checkout']).where('store_id','=',quote.store.id).executeTakeFirst();
    if (!account?.merchant_id || account.status !== 'connected' || !account.payments_receivable || !account.primary_email_confirmed || !account.enabled_for_checkout) return reply.code(409).send({ error: 'paypal_unavailable' });
    const config = getPayPalConfig();
    if (!config || !config.partnerMerchantId) return reply.code(503).send({ error: 'paypal_platform_not_configured' });
    const orderId = randomUUID();
    const unit = {
      reference_id: orderId,
      custom_id: orderId,
      invoice_id: `${quote.store.id.slice(0,8)}-${Date.now()}`,
      description: `${quote.lines.length} item${quote.lines.length === 1 ? '' : 's'} from ${quote.store.name}`.slice(0, 127),
      payee: { merchant_id: account.merchant_id },
      amount: { currency_code: quote.currency, value: money(quote.totalCents), breakdown: {
        item_total: { currency_code: quote.currency, value: money(quote.subtotalCents) },
        discount: { currency_code: quote.currency, value: money(quote.discountCents) },
        shipping: { currency_code: quote.currency, value: money(quote.shippingCents) },
        tax_total: { currency_code: quote.currency, value: money(quote.taxCents) },
      } },
      items: quote.lines.map((line) => ({ name: emailName(line.title).slice(0, 127), ...(line.variantTitle !== 'Default' ? { description: line.variantTitle.slice(0, 127) } : {}), quantity: String(line.quantity), unit_amount: { currency_code: quote.currency, value: money(line.unitPriceCents) }, ...(line.sku ? { sku: line.sku.slice(0, 127) } : {}), category: line.productType === 'digital' ? 'DIGITAL_GOODS' : 'PHYSICAL_GOODS' })),
      ...(quote.physical ? { shipping: { name: { full_name: `${body.address.firstName} ${body.address.lastName}`.slice(0, 300) }, address: { address_line_1: body.address.address1, ...(body.address.address2 ? { address_line_2: body.address.address2 } : {}), admin_area_2: body.address.city, ...(body.address.region ? { admin_area_1: body.address.region } : {}), ...(body.address.postalCode ? { postal_code: body.address.postalCode } : {}), country_code: body.address.countryCode } } } : {}),
    };
    let providerOrder: { id: string };
    try {
      providerOrder = await payPalRequest(config, '/v2/checkout/orders', { method: 'POST', body: { intent: 'CAPTURE', purchase_units: [unit], payment_source: { paypal: { experience_context: { shipping_preference: quote.physical ? 'SET_PROVIDED_ADDRESS' : 'NO_SHIPPING', user_action: 'PAY_NOW' } } } }, merchantId: account.merchant_id, requestId: payPalRequestId() });
    } catch (error) {
      req.log.error({ err: error }, 'Unable to create PayPal checkout order');
      return reply.code(502).send({ error: 'paypal_order_creation_failed' });
    }
    try {
      await db.transaction().execute(async (trx) => {
        const number = await sql<{ order_number: number }>`select app.next_order_number(${quote.store.id}::uuid) as order_number`.execute(trx);
        const marketingConsent = quote.preferences.marketingConsent && body.address.marketingConsent;
        const customer = await sql<{ id: string }>`insert into customers (store_id,email,first_name,last_name,phone,accepts_marketing)
          values (${quote.store.id}::uuid,${body.address.email.toLowerCase()},${body.address.firstName},${body.address.lastName || null},${body.address.phone || null},${marketingConsent})
          on conflict (store_id,lower(email)) where email is not null do update set first_name=excluded.first_name,last_name=excluded.last_name,phone=excluded.phone,
          accepts_marketing=customers.accepts_marketing or excluded.accepts_marketing,updated_at=now() returning id`.execute(trx);
        await trx.insertInto('orders').values({ id: orderId, store_id: quote.store.id, order_number: Number(number.rows[0]!.order_number), customer_id: customer.rows[0]!.id, email: body.address.email.toLowerCase(), currency: quote.currency,
          subtotal_cents: quote.subtotalCents, discount_cents: quote.discountCents, shipping_cents: quote.shippingCents, tax_cents: quote.taxCents, total_cents: quote.totalCents,
          payment_status: 'pending', fulfilment_status: 'unfulfilled', status: 'open', first_name: body.address.firstName, last_name: body.address.lastName, phone: body.address.phone || null,
          shipping_address: quote.requiresShippingAddress ? { address1: body.address.address1, address2: body.address.address2, ...(quote.preferences.companyField && body.address.company ? { company: body.address.company } : {}), city: body.address.city, region: body.address.region, county: body.address.county, postalCode: body.address.postalCode, countryCode: body.address.countryCode || quote.store.country?.trim().toUpperCase() || 'US', selectedRateName: quote.selectedRate?.name ?? null } : null,
          customer_note: quote.preferences.orderNotes ? body.orderNote || null : null,
          terms_accepted_at: quote.preferences.termsAcceptance && body.termsAccepted ? new Date() : null,
          discount_code: quote.discountCode, paypal_order_id: providerOrder.id }).execute();
        await trx.insertInto('order_items').values(toOrderItems(quote.lines).map((line) => ({ ...line, store_id: quote.store.id, order_id: orderId }))).execute();
        const inventoryLines = quote.lines.filter((line) => line.productType === 'physical').map((line) => ({ variantId: line.variantId, quantity: line.quantity }));
        if (quote.preferences.inventoryReservation === 'at_order' && !await decrementInventory(trx, quote.store.id, inventoryLines)) throw new Error('inventory_changed');
        await trx.insertInto('paypal_transactions').values({ purpose: 'store_order', store_id: quote.store.id, order_id: orderId, theme_id: null, plan_id: null, buyer_user_id: null, paypal_merchant_id: account.merchant_id,
          paypal_order_id: providerOrder.id, currency: quote.currency, amount_cents: quote.totalCents, status: 'created', metadata: { taxRatePercent: quote.taxRatePercent, inventoryReservation: quote.preferences.inventoryReservation, inventoryLines } }).execute();
      });
    } catch (error) {
      req.log.error({ err: error }, 'Unable to record pending PayPal checkout order');
      if (error instanceof Error && error.message === 'inventory_changed') return reply.code(409).send({ error: 'insufficient_inventory' });
      return reply.code(500).send({ error: 'order_record_failed' });
    }
    return reply.code(201).send({ id: providerOrder.id, orderId });
  });

  app.post('/public/stores/:slug/paypal/orders/:paypalOrderId/capture', async (req, reply) => {
    const { slug, paypalOrderId } = z.object({ slug: z.string().max(100), paypalOrderId: z.string().min(5).max(100) }).parse(req.params);
    const store = await db.selectFrom('stores').select(['id','name']).where('slug','=',slug).executeTakeFirst();
    if (!store) return reply.code(404).send({ error: 'store_unavailable' });
    const transaction = await db.selectFrom('paypal_transactions').selectAll().where('purpose','=','store_order').where('store_id','=',store.id).where('paypal_order_id','=',paypalOrderId).executeTakeFirst();
    if (!transaction || !transaction.paypal_merchant_id) return reply.code(404).send({ error: 'payment_order_not_found' });
    if (transaction.status === 'captured') return { ok: true, orderId: transaction.order_id };
    const config = getPayPalConfig();
    if (!config) return reply.code(503).send({ error: 'paypal_not_configured' });
    let capture: { status?: string; purchase_units?: { payments?: { captures?: { id: string; status: string; amount: { value: string; currency_code: string } }[] } }[] };
    try { capture = await payPalRequest(config, `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, { method: 'POST', body: {}, merchantId: transaction.paypal_merchant_id, requestId: `capture-${transaction.id}` }); }
    catch (error) { req.log.error({ err: error }, 'Unable to capture PayPal checkout'); return reply.code(502).send({ error: 'paypal_capture_failed' }); }
    const captured = capture.purchase_units?.[0]?.payments?.captures?.[0];
    if (capture.status !== 'COMPLETED' || captured?.status !== 'COMPLETED' || captured.amount.currency_code !== transaction.currency.trim() || Math.round(Number(captured.amount.value) * 100) !== Number(transaction.amount_cents)) {
      return reply.code(402).send({ error: 'payment_not_completed' });
    }
    const settlement = await settlePayPalOrder(db, { paypalOrderId, captureId: captured.id, amountCents: Math.round(Number(captured.amount.value) * 100), currency: captured.amount.currency_code });
    if (!settlement.ok) return reply.code(settlement.error === 'payment_order_not_found' ? 404 : 409).send({ error: settlement.error });
    return { ok: true, orderId: settlement.orderId, orderNumber: settlement.orderNumber, inventoryWarning: settlement.inventoryWarning };
  });
};

export const storePaymentRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
  app.get('/stores/:storeId/theme-purchases', { preHandler: requireStore(db, 'themes:manage') }, async (req) => {
    const items = await db.selectFrom('store_theme_purchases as p').innerJoin('themes as t','t.id','p.theme_id').select(['t.id','t.slug','p.purchased_at']).where('p.store_id','=',req.tenant!.storeId).execute();
    return { items };
  });
  app.get('/stores/:storeId/paypal', { preHandler: requireStore(db, 'settings:read') }, async (req) => {
    const storeId = req.tenant!.storeId;
    const account = await db.selectFrom('store_paypal_accounts').select(['merchant_id','status','payments_receivable','primary_email_confirmed','enabled_for_checkout','merchant_email','updated_at']).where('store_id','=',storeId).executeTakeFirst();
    const config = getPayPalConfig();
    return { connected: Boolean(account?.status === 'connected' && account.payments_receivable && account.primary_email_confirmed), enabled: account?.enabled_for_checkout ?? false,
      merchantId: account?.merchant_id ?? null, merchantEmail: account?.merchant_email ?? null, status: account?.status ?? 'not_connected', platformReady: Boolean(config?.partnerMerchantId && config.attributionId) };
  });

  app.post('/stores/:storeId/paypal/connect', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const config = getPayPalConfig();
    if (!await hasPaidPlan(db, tenant.storeId)) return reply.code(402).send({ error: 'plan_required' });
    if (!config || !config.partnerMerchantId || !config.attributionId) return reply.code(503).send({ error: 'paypal_partner_not_configured' });
    const store = await db.selectFrom('stores').select(['id','name','slug']).where('id','=',tenant.storeId).executeTakeFirstOrThrow();
    const existing = await db.selectFrom('store_paypal_accounts').select(['onboarding_tracking_id']).where('store_id','=',tenant.storeId).executeTakeFirst();
    const trackingId = existing?.onboarding_tracking_id ?? randomUUID();
    if (!existing) await db.insertInto('store_paypal_accounts').values({ store_id: tenant.storeId, onboarding_tracking_id: trackingId, status: 'pending' }).execute();
    const webUrl = (process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '');
    try {
      const referral = await payPalRequest<{ links?: { rel: string; href: string }[] }>(config, '/v2/customer/partner-referrals', { method: 'POST', merchantId: config.partnerMerchantId, requestId: `referral-${trackingId}`, body: {
        tracking_id: trackingId,
        products: ['PPCP'],
        operations: [{ operation: 'API_INTEGRATION', api_integration_preference: { rest_api_integration: { integration_method: 'PAYPAL', integration_type: 'THIRD_PARTY', third_party_details: { features: ['PAYMENT','REFUND'] } } } }],
        legal_consents: [{ type: 'SHARE_DATA_CONSENT', granted: true }],
        partner_config_override: { return_url: `${webUrl}/settings/payments/paypal/callback`, return_url_description: `Connect PayPal to ${store.name}`, show_add_credit_card: false },
      } });
      const actionUrl = referral.links?.find((link) => link.rel === 'action_url')?.href;
      if (!actionUrl) throw new Error('PayPal did not return a seller onboarding link');
      await db.updateTable('store_paypal_accounts').set({ status: 'pending', updated_at: new Date() }).where('store_id','=',store.id).execute();
      return { actionUrl };
    } catch (error) { req.log.error({ err: error }, 'PayPal seller onboarding could not start'); return reply.code(502).send({ error: 'paypal_onboarding_failed' }); }
  });

  app.post('/stores/:storeId/paypal/complete', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    if (!await hasPaidPlan(db, tenant.storeId)) return reply.code(402).send({ error: 'plan_required' });
    const body = z.object({ merchantId: z.string().trim().min(3).max(100), trackingId: z.string().uuid() }).parse(req.body);
    const config = getPayPalConfig();
    if (!config || !config.partnerMerchantId || !config.attributionId) return reply.code(503).send({ error: 'paypal_partner_not_configured' });
    const account = await db.selectFrom('store_paypal_accounts').select('onboarding_tracking_id').where('store_id','=',tenant.storeId).executeTakeFirst();
    if (!account || account.onboarding_tracking_id !== body.trackingId) return reply.code(400).send({ error: 'paypal_onboarding_session_invalid' });
    try {
      const status = await payPalRequest<{ payments_receivable?: boolean; primary_email_confirmed?: boolean; primary_email?: string }>(config,
        `/v1/customer/partners/${encodeURIComponent(config.partnerMerchantId)}/merchant-integrations/${encodeURIComponent(body.merchantId)}`, { merchantId: config.partnerMerchantId });
      const connected = status.payments_receivable === true && status.primary_email_confirmed === true;
      await db.updateTable('store_paypal_accounts').set({ merchant_id: body.merchantId, merchant_email: status.primary_email ?? null, payments_receivable: status.payments_receivable === true,
        primary_email_confirmed: status.primary_email_confirmed === true, status: connected ? 'connected' : 'restricted', enabled_for_checkout: connected, updated_at: new Date() }).where('store_id','=',tenant.storeId).execute();
      await audit(db, tenant, 'paypal.account_connected', 'payment_account', tenant.storeId, { connected });
      return { connected, paymentsReceivable: status.payments_receivable === true, emailConfirmed: status.primary_email_confirmed === true };
    } catch (error) { req.log.error({ err: error }, 'PayPal seller account status verification failed'); return reply.code(502).send({ error: 'paypal_account_verification_failed' }); }
  });

  app.patch('/stores/:storeId/paypal', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    if (enabled && !await hasPaidPlan(db, tenant.storeId)) return reply.code(402).send({ error: 'plan_required' });
    const account = await db.selectFrom('store_paypal_accounts').select(['merchant_id','status','payments_receivable','primary_email_confirmed']).where('store_id','=',tenant.storeId).executeTakeFirst();
    if (enabled && (!account || account.status !== 'connected' || !account.merchant_id || !account.payments_receivable || !account.primary_email_confirmed)) return reply.code(409).send({ error: 'paypal_account_not_ready' });
    if (!account) return reply.code(404).send({ error: 'paypal_account_not_connected' });
    await db.updateTable('store_paypal_accounts').set({ enabled_for_checkout: enabled, updated_at: new Date() }).where('store_id','=',tenant.storeId).execute();
    await audit(db, tenant, enabled ? 'paypal.checkout_enabled' : 'paypal.checkout_disabled', 'payment_account', tenant.storeId);
    return { enabled };
  });

  app.get('/stores/:storeId/stripe', { preHandler: requireStore(db, 'settings:read') }, async (req) => {
    const storeId = req.tenant!.storeId;
    const account = await db.selectFrom('store_stripe_accounts').selectAll().where('store_id', '=', storeId).executeTakeFirst();
    let ready = Boolean(account?.charges_enabled && account.details_submitted);
    let detailsSubmitted = account?.details_submitted ?? false;
    let chargesEnabled = account?.charges_enabled ?? false;
    let payoutsEnabled = account?.payouts_enabled ?? false;
    if (stripe && account) {
      try {
        const live = await stripe.accounts.retrieve(account.account_id);
        detailsSubmitted = live.details_submitted === true;
        chargesEnabled = live.charges_enabled === true;
        payoutsEnabled = live.payouts_enabled === true;
        ready = detailsSubmitted && chargesEnabled;
        await db.updateTable('store_stripe_accounts').set({ details_submitted: detailsSubmitted, charges_enabled: chargesEnabled, payouts_enabled: payoutsEnabled, updated_at: new Date() }).where('store_id', '=', storeId).execute();
      } catch (error) { req.log.warn({ err: error }, 'Unable to refresh connected Stripe account status'); }
    }
    return { configured: Boolean(stripe && process.env.STRIPE_PUBLISHABLE_KEY), connected: Boolean(account), accountId: account?.account_id ?? null,
      ready, enabled: account?.enabled_for_checkout ?? false, detailsSubmitted, chargesEnabled, payoutsEnabled,
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY ?? null };
  });

  app.post('/stores/:storeId/stripe/connect', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    if (!await hasPaidPlan(db, req.tenant!.storeId)) return reply.code(402).send({ error: 'plan_required' });
    if (!stripe || !process.env.STRIPE_PUBLISHABLE_KEY) return reply.code(503).send({ error: 'stripe_platform_not_configured' });
    const tenant = req.tenant!;
    const store = await db.selectFrom('stores').select(['id', 'name', 'country']).where('id', '=', tenant.storeId).executeTakeFirstOrThrow();
    try {
      let account = await db.selectFrom('store_stripe_accounts').select('account_id').where('store_id', '=', tenant.storeId).executeTakeFirst();
      if (!account) {
        const country = /^[A-Za-z]{2}$/.test(store.country?.trim() ?? '') ? store.country!.trim().toUpperCase() : 'US';
        const created = await stripe.accounts.create({ type: 'express', country, capabilities: { card_payments: { requested: true }, transfers: { requested: true } }, business_profile: { name: store.name } });
        account = { account_id: created.id };
        await db.insertInto('store_stripe_accounts').values({ store_id: tenant.storeId, account_id: created.id }).execute();
      }
      const base = (process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '');
      const link = await stripe.accountLinks.create({ account: account.account_id, type: 'account_onboarding', refresh_url: `${base}/settings/payments?stripe=refresh`, return_url: `${base}/settings/payments?stripe=return` });
      await audit(db, tenant, 'stripe.account_onboarding_started', 'payment_account', tenant.storeId, { accountId: account.account_id });
      return { actionUrl: link.url };
    } catch (error) { req.log.error({ err: error }, 'Stripe connected account onboarding could not start'); return reply.code(502).send({ error: 'stripe_onboarding_failed' }); }
  });

  app.patch('/stores/:storeId/stripe', { preHandler: requireStore(db, 'settings:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    if (enabled && !await hasPaidPlan(db, tenant.storeId)) return reply.code(402).send({ error: 'plan_required' });
    const account = await db.selectFrom('store_stripe_accounts').selectAll().where('store_id', '=', tenant.storeId).executeTakeFirst();
    if (!account) return reply.code(404).send({ error: 'stripe_account_not_connected' });
    if (enabled && (!stripe || !account.charges_enabled || !account.details_submitted)) return reply.code(409).send({ error: 'stripe_account_not_ready' });
    await db.updateTable('store_stripe_accounts').set({ enabled_for_checkout: enabled, updated_at: new Date() }).where('store_id', '=', tenant.storeId).execute();
    await audit(db, tenant, enabled ? 'stripe.checkout_enabled' : 'stripe.checkout_disabled', 'payment_account', tenant.storeId);
    return { enabled };
  });

  app.post('/stores/:storeId/orders/:orderId/refunds', { preHandler: requireStore(db, 'orders:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { orderId } = z.object({ storeId:z.string().uuid(), orderId:z.string().uuid() }).parse(req.params);
    const body = z.object({ amountCents:z.number().int().positive().optional(), reason:z.string().trim().max(500).optional() }).parse(req.body);
    const order = await db.selectFrom('orders').select(['id','payment_status','payment_method','total_cents','currency','order_number']).where('id','=',orderId).where('store_id','=',tenant.storeId).executeTakeFirst();
    if (!order) return reply.code(404).send({ error:'order_not_found' });
    if (!['paid','partially_refunded'].includes(order.payment_status)) return reply.code(409).send({ error:'order_not_refundable' });
    const amountCents = body.amountCents ?? Number(order.total_cents);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > Number(order.total_cents)) return reply.code(400).send({ error:'refund_amount_invalid' });
    const result = await db.transaction().execute(async (trx) => {
      const locked = await trx.selectFrom('orders').select(['id','payment_status','payment_method','total_cents',sql<boolean>`payment_details->>'pendingRefundId' is not null`.as('refund_pending'),sql<string | null>`payment_details->>'lastRefundRequest'`.as('last_request')]).where('id','=',order.id).where('store_id','=',tenant.storeId).forUpdate().executeTakeFirst();
      if (!locked || !['paid','partially_refunded'].includes(locked.payment_status)) return { error:'order_not_refundable' as const };
      if (locked.refund_pending) return { error:'refund_pending' as const };
      const prior = locked.payment_method === 'stripe'
        ? await trx.selectFrom('stripe_store_payments').select(['id','payment_intent_id','amount_cents','refunded_amount_cents']).where('store_id','=',tenant.storeId).where('order_id','=',order.id).executeTakeFirst()
        : locked.payment_method === 'paypal'
          ? await trx.selectFrom('paypal_transactions').select(['id','paypal_order_id','paypal_capture_id','paypal_merchant_id','amount_cents','refunded_amount_cents']).where('purpose','=','store_order').where('store_id','=',tenant.storeId).where('order_id','=',order.id).executeTakeFirst()
          : null;
      if (!prior) return { error:'payment_provider_not_supported' as const };
      const remaining = Number(prior.amount_cents) - Number(prior.refunded_amount_cents);
      if (amountCents > remaining) return { error:'refund_amount_exceeds_remaining' as const };
      const targetRefunded = Number(prior.refunded_amount_cents) + amountCents;
      async function pending(refundId: string) {
        await trx.updateTable('orders').set({
          payment_details: sql`coalesce(payment_details, '{}'::jsonb) || jsonb_build_object('pendingRefundId', ${refundId}::text, 'lastRefundRequest', ${refundId}::text)`,
        }).where('store_id','=',tenant.storeId).where('id','=',orderId).execute();
        return { status: 'pending' as const, refundId };
      }
      let refundId:string;
      if (locked.payment_method === 'stripe') {
        if (!stripe) return { error:'stripe_not_configured' as const };
        const account = await trx.selectFrom('store_stripe_accounts').select('account_id').where('store_id','=',tenant.storeId).executeTakeFirst();
        if (!account) return { error:'stripe_account_not_connected' as const };
        const payment = prior as { payment_intent_id:string };
        try {
          const refund = await stripe.refunds.create({ payment_intent:payment.payment_intent_id, amount:amountCents, reason:'requested_by_customer', metadata:{ snapshop_order_id:order.id, note:body.reason ?? '' } }, { stripeAccount:account.account_id,idempotencyKey:`snapshop-refund-${order.id}-${targetRefunded}-${locked.last_request ?? 'initial'}` });
          if (refund.status === 'pending' && refund.id) return pending(refund.id);
          if (refund.status !== 'succeeded' || !refund.id) return { error:'refund_not_accepted' as const };
          refundId = refund.id;
        } catch (error) { req.log.error({ err:error,orderId },'Stripe refund request failed'); return { error:'stripe_refund_failed' as const }; }
        await trx.updateTable('stripe_store_payments').set({ refunded_amount_cents:sql`${targetRefunded}`,status:targetRefunded>=Number(prior.amount_cents)?'refunded':'partially_refunded',updated_at:new Date() }).where('id','=',prior.id).execute();
      } else {
        const payment = prior as { paypal_capture_id:string|null; paypal_merchant_id:string|null; paypal_order_id:string; id:string; amount_cents:unknown; refunded_amount_cents:unknown };
        const config = getPayPalConfig();
        if (!config) return { error:'paypal_not_configured' as const };
        if (!payment.paypal_capture_id || !payment.paypal_merchant_id) return { error:'paypal_capture_missing' as const };
        try {
          const refund = await payPalRequest<{ id:string; status:string }>(config,`/v2/payments/captures/${encodeURIComponent(payment.paypal_capture_id)}/refund`,{ method:'POST',merchantId:payment.paypal_merchant_id,requestId:`snapshop-refund-${order.id}-${targetRefunded}`,body:{ amount:{ value:(amountCents/100).toFixed(2),currency_code:order.currency.trim().toUpperCase() }, ...(body.reason?{ note_to_payer:body.reason.slice(0,255) }:{}) } });
          if (refund.status === 'PENDING' && refund.id) return pending(refund.id);
          if (refund.status !== 'COMPLETED' || !refund.id) return { error:'refund_not_completed' as const };
          refundId = refund.id;
          await trx.insertInto('payment_provider_refunds').values({ provider:'paypal',refund_id:refund.id,store_id:tenant.storeId,order_id:order.id,amount_cents:amountCents,currency:order.currency.trim().toUpperCase() }).onConflict((oc)=>oc.columns(['provider','refund_id']).doNothing()).execute();
        } catch (error) { req.log.error({ err:error,orderId },'PayPal refund request failed'); return { error:'paypal_refund_failed' as const }; }
        await trx.updateTable('paypal_transactions').set({ refunded_amount_cents:sql`${targetRefunded}`,status:targetRefunded>=Number(payment.amount_cents)?'refunded':'partially_refunded',updated_at:new Date() }).where('id','=',payment.id).execute();
      }
      const status = targetRefunded >= Number(prior.amount_cents) ? 'refunded' : 'partially_refunded';
      await trx.updateTable('orders').set({ payment_status:status }).where('id','=',order.id).where('store_id','=',tenant.storeId).execute();
      return { status, refundedAmountCents:targetRefunded, refundId };
    });
    if ('error' in result && typeof result.error === 'string') return reply.code(['order_not_refundable','refund_pending'].includes(result.error) ? 409 : result.error.includes('not_found') ? 404 : 400).send({ error:result.error });
    await audit(db,tenant,result.status === 'pending' ? 'order.refund_pending' : 'order.refund_issued','order',order.id,{ orderNumber:order.order_number,amountCents,refundId:result.refundId,status:result.status,reason:body.reason });
    return { ok:true,...result };
  });

  app.get('/stores/:storeId/billing/subscription', { preHandler: requireStore(db, 'billing:manage') }, async (req) => {
    const subscription = await db.selectFrom('platform_subscriptions as s').innerJoin('platform_subscription_plans as p','p.id','s.plan_id')
      .select(['s.id','s.status','s.billing_interval','s.started_at','s.current_period_end','s.trial_started_at','s.trial_ends_at','s.cancel_at_period_end','s.payment_provider','p.id as plan_id','p.name as plan_name','p.monthly_price_cents','p.annual_price_cents','p.currency'])
      .where('s.store_id','=',req.tenant!.storeId).executeTakeFirst();
    return { subscription: subscription ? { ...subscription, monthly_price_cents: Number(subscription.monthly_price_cents), annual_price_cents: Number(subscription.annual_price_cents) } : null };
  });

  app.get('/stores/:storeId/billing/access', { preHandler: requireStore(db) }, async (req) => {
    const storeId = req.tenant!.storeId;
    const subscription = await db.selectFrom('platform_subscriptions as s').innerJoin('platform_subscription_plans as p','p.id','s.plan_id')
      .select(['s.status','s.current_period_end','s.trial_started_at','s.trial_ends_at','p.slug as plan_slug','p.name as plan_name'])
      .where('s.store_id','=',storeId).executeTakeFirst();
    const trialAccount = await db.selectFrom('platform_trial_accounts').select('user_id').where('user_id','=',req.tenant!.userId).executeTakeFirst();
    const now = new Date();
    const paid = subscription?.status === 'active' && (!subscription.current_period_end || subscription.current_period_end > now) && subscription.plan_slug !== 'free-trial';
    const trial = subscription?.status === 'trialing' && (!subscription.trial_ends_at || subscription.trial_ends_at > now);
    // Existing workspaces created before the trial launch retain their current access.
    const legacy = !subscription && !trialAccount;
    return {
      canAccessWorkspace: Boolean(paid || trial || legacy),
      hasPaidPlan: Boolean(paid),
      isTrial: Boolean(subscription?.status === 'trialing' && subscription.trial_started_at),
      trialStartedAt: subscription?.trial_started_at ?? null,
      trialEndsAt: subscription?.trial_ends_at ?? (subscription?.status === 'trialing' ? subscription.current_period_end : null),
      planName: subscription?.plan_name ?? null,
      legacy,
    };
  });

  app.post('/stores/:storeId/discount-codes', { preHandler: requireStore(db, 'marketing:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = z.object({ code: z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9_-]+$/).transform((v) => v.toUpperCase()), type: z.enum(['percentage','fixed']), value: z.number().int().positive(), currency: z.string().length(3).optional().nullable(), minimumSubtotalCents: z.number().int().min(0).default(0), usageLimit: z.number().int().positive().nullable().optional(), startsAt: z.coerce.date().nullable().optional(), expiresAt: z.coerce.date().nullable().optional(), active: z.boolean().default(true) }).parse(req.body);
    if (body.type === 'percentage' && body.value > 10000) return reply.code(400).send({ error: 'invalid_discount_value' });
    const result = await db.insertInto('discount_codes').values({ store_id: tenant.storeId, code: body.code, discount_type: body.type, value: body.value, currency: body.currency?.toUpperCase() ?? null, minimum_subtotal_cents: body.minimumSubtotalCents, usage_limit: body.usageLimit ?? null, starts_at: body.startsAt ?? null, expires_at: body.expiresAt ?? null, active: body.active }).returning(['id','code']).executeTakeFirstOrThrow();
    await audit(db, tenant, 'discount_code.created', 'discount_code', result.id, { code: result.code });
    return reply.code(201).send(result);
  });
  app.get('/stores/:storeId/discount-codes', { preHandler: requireStore(db, 'marketing:write') }, async (req) => {
    const items = await db.selectFrom('discount_codes').selectAll().where('store_id','=',req.tenant!.storeId).orderBy('created_at','desc').execute();
    return { items: items.map((item) => ({ ...item, value: Number(item.value), minimum_subtotal_cents: Number(item.minimum_subtotal_cents) })) };
  });
  app.patch('/stores/:storeId/discount-codes/:codeId', { preHandler: requireStore(db, 'marketing:write') }, async (req, reply) => {
    const tenant = req.tenant!; const { codeId } = z.object({ codeId: z.string().uuid() }).parse(req.params); const { active } = z.object({ active: z.boolean() }).parse(req.body);
    const updated = await db.updateTable('discount_codes').set({ active, updated_at: new Date() }).where('store_id','=',tenant.storeId).where('id','=',codeId).returning('id').executeTakeFirst();
    if (!updated) return reply.code(404).send({ error: 'not_found' });
    await audit(db, tenant, active ? 'discount_code.activated' : 'discount_code.deactivated', 'discount_code', codeId);
    return { ok: true };
  });
};
