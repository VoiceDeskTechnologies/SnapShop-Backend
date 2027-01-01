import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuthUser } from './auth.js';
import type { Db } from './db/index.js';

export interface Tenant {
  storeId: string;
  userId: string;
  permissions: Set<string>;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
    tenant?: Tenant;
  }
}

const uuid = z.string().uuid();

/**
 * Tenant-aware authorization. Resolves the caller's membership in :storeId and
 * checks the required permission. Non-members get 404 so store ids are not discoverable.
 */
export function requireStore(db: Db, permission?: string) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const storeId = (req.params as { storeId?: string }).storeId;
    if (!req.user || !storeId || !uuid.safeParse(storeId).success) {
      return reply.code(404).send({ error: 'not_found' });
    }
    const rows = await db
      .selectFrom('store_memberships as m')
      .innerJoin('stores as s', 's.id', 'm.store_id')
      .innerJoin('organisations as o', 'o.id', 's.organisation_id')
      .leftJoin('platform_merchant_accounts as a', 'a.user_id', 'o.owner_id')
      .leftJoin('role_permissions as rp', 'rp.role_id', 'm.role_id')
      .select(['rp.permission_key', 'a.status as account_status', 's.status as store_status'])
      .where('m.store_id', '=', storeId)
      .where('m.user_id', '=', req.user.id)
      .execute();
    if (rows.length === 0) return reply.code(404).send({ error: 'not_found' });
    const merchantAccount = rows[0];
    if (merchantAccount?.account_status === 'suspended') return reply.code(403).send({ error: 'merchant_suspended' });
    if (merchantAccount?.store_status === 'paused' || merchantAccount?.store_status === 'closed') return reply.code(403).send({ error: `store_${merchantAccount.store_status}` });
    const permissions = new Set(rows.flatMap((r) => r.permission_key === null ? [] : [r.permission_key]));
    if (permission && !permissions.has(permission)) {
      return reply.code(403).send({ error: 'forbidden', required: permission });
    }
    req.tenant = { storeId, userId: req.user.id, permissions };
    if (['GET','HEAD','OPTIONS'].includes(req.method)) return;

    // Once a newly issued trial has ended, keep read access and plan checkout,
    // but reject store mutations until a paid plan is active.
    const subscription = await db.selectFrom('platform_subscriptions as s').innerJoin('platform_subscription_plans as p','p.id','s.plan_id')
      .select(['s.status','s.current_period_end','s.trial_ends_at','p.slug as plan_slug'])
      .where('s.store_id','=',storeId).executeTakeFirst();
    const now = new Date();
    const subscriptionExpired = Boolean(subscription && (
      subscription.status === 'trialing' && subscription.trial_ends_at && subscription.trial_ends_at <= now ||
      subscription.status === 'active' && subscription.current_period_end && subscription.current_period_end <= now ||
      ['past_due','paused','canceled'].includes(subscription.status)
    ));
    if (subscriptionExpired) {
      const path = req.url.split('?')[0] ?? '';
      let planCheckout = path.endsWith('/billing/stripe/checkout')
        || (path.endsWith('/billing/paypal/orders') && (req.body as { purpose?: string } | undefined)?.purpose === 'plan_purchase');
      const captureMatch = path.match(/\/billing\/paypal\/orders\/([^/]+)\/capture$/);
      if (!planCheckout && captureMatch) {
        const transaction = await db.selectFrom('paypal_transactions').select('purpose').where('store_id','=',storeId).where('paypal_order_id','=',decodeURIComponent(captureMatch[1]!)).where('buyer_user_id','=',req.user.id).executeTakeFirst();
        planCheckout = transaction?.purpose === 'plan_purchase';
      }
      if (!planCheckout) return reply.code(402).send({ error: 'plan_required' });
    }
  };
}

export async function hasPaidPlan(db: Db, storeId: string) {
  const subscription = await db.selectFrom('platform_subscriptions as s').innerJoin('platform_subscription_plans as p','p.id','s.plan_id')
    .select(['s.status','s.current_period_end','p.slug as plan_slug'])
    .where('s.store_id','=',storeId).executeTakeFirst();
  return Boolean(subscription?.status === 'active' && subscription.plan_slug !== 'free-trial' && (!subscription.current_period_end || subscription.current_period_end > new Date()));
}

export async function audit(
  db: Db,
  tenant: Tenant,
  action: string,
  entityType: string,
  entityId: string,
  metadata: Record<string, unknown> = {},
) {
  await db
    .insertInto('audit_logs')
    .values({
      store_id: tenant.storeId,
      actor_id: tenant.userId,
      action,
      entity_type: entityType,
      entity_id: entityId,
      metadata: JSON.stringify(metadata) as unknown as Record<string, unknown>,
    })
    .execute();
}
