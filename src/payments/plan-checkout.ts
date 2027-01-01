import { z } from 'zod';
import type { Db } from '../db/index.js';

export const planProviderKeys = { paypal: 'billing.plan_paypal_enabled', stripe: 'billing.plan_stripe_enabled' } as const;

export const planBillingDetails = z.object({
  firstName: z.string().trim().min(1).max(60),
  lastName: z.string().trim().min(1).max(60),
  email: z.string().trim().email().max(254),
  address1: z.string().trim().min(1).max(120),
  address2: z.string().trim().max(120).optional(),
  city: z.string().trim().min(1).max(100),
  region: z.string().trim().max(100).optional(),
  postalCode: z.string().trim().max(32).optional(),
  country: z.string().trim().regex(/^[A-Z]{2}$/),
}).strict();

export async function planPaymentOptions(db: Db, storeId: string) {
  const [settings, subscription] = await Promise.all([
    db.selectFrom('platform_settings').select(['setting_key', 'value'])
      .where('setting_key', 'in', Object.values(planProviderKeys)).execute(),
    db.selectFrom('platform_subscriptions').select(['payment_provider', 'stripe_subscription_id', 'status', 'current_period_end'])
      .where('store_id', '=', storeId).executeTakeFirst(),
  ]);
  const flags = Object.fromEntries(settings.map(row => [row.setting_key, row.value]));
  const activeStripe = subscription?.payment_provider === 'stripe' && Boolean(subscription.stripe_subscription_id)
    && subscription.status !== 'canceled';
  const activePrepaid = subscription?.payment_provider === 'paypal' && subscription.status === 'active'
    && Boolean(subscription.current_period_end && new Date(subscription.current_period_end) > new Date());
  return {
    paypal: flags[planProviderKeys.paypal] !== false,
    stripe: flags[planProviderKeys.stripe] === true,
    activeStripe,
    activePrepaid,
  };
}

export async function completePlatformPayPalPurchase(db: Db, input: {
  orderId: string; captureId: string; currency: string; amountCents: number;
}) {
  return db.transaction().execute(async trx => {
    const purchase = await trx.selectFrom('paypal_transactions').selectAll()
      .where('paypal_order_id', '=', input.orderId).where('purpose', 'in', ['plan_purchase', 'theme_purchase'])
      .forUpdate().executeTakeFirst();
    if (!purchase?.store_id || purchase.currency.trim() !== input.currency || Number(purchase.amount_cents) !== input.amountCents) return false;
    if (purchase.paypal_capture_id) return purchase.paypal_capture_id === input.captureId;
    if (purchase.purpose === 'plan_purchase' && purchase.plan_id) {
      await trx.selectFrom('stores').select('id').where('id', '=', purchase.store_id).forUpdate().executeTakeFirstOrThrow();
      const existing = await trx.selectFrom('platform_subscriptions').select(['current_period_end', 'status', 'payment_provider', 'stripe_subscription_id'])
        .where('store_id', '=', purchase.store_id).executeTakeFirst();
      if (existing?.payment_provider === 'stripe' && existing.stripe_subscription_id && existing.status !== 'canceled') return false;
      const interval = purchase.metadata?.billingInterval === 'annual' ? 'annual' : 'monthly';
      const now = new Date();
      const previous = existing?.status === 'active' && existing.current_period_end ? new Date(existing.current_period_end) : null;
      const end = previous && previous > now ? previous : now;
      const day = end.getUTCDate();
      end.setUTCDate(1);
      end.setUTCMonth(end.getUTCMonth() + (interval === 'annual' ? 12 : 1));
      const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
      end.setUTCDate(Math.min(day, lastDay));
      const values = {
        plan_id: purchase.plan_id, status: 'active', billing_interval: interval, current_period_end: end,
        payment_provider: 'paypal', stripe_customer_id: null, stripe_subscription_id: null, cancel_at_period_end: false,
        updated_by: purchase.buyer_user_id,
      } as const;
      await trx.insertInto('platform_subscriptions').values({ store_id: purchase.store_id, ...values })
        .onConflict(oc => oc.column('store_id').doUpdateSet({ ...values, updated_at: new Date() })).execute();
    } else if (purchase.purpose === 'theme_purchase' && purchase.theme_id) {
      await trx.insertInto('store_theme_purchases').values({ store_id: purchase.store_id, theme_id: purchase.theme_id, transaction_id: purchase.id })
        .onConflict(oc => oc.columns(['store_id', 'theme_id']).doNothing()).execute();
    } else {
      return false;
    }
    await trx.updateTable('paypal_transactions').set({ status: 'captured', paypal_capture_id: input.captureId, updated_at: new Date() })
      .where('id', '=', purchase.id).execute();
    return true;
  });
}
