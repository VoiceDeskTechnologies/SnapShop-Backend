import type { Db } from '../db/index.js';

export async function canStoreOperate(db: Db, storeId: string) {
  const subscription = await db.selectFrom('platform_subscriptions as s').innerJoin('platform_subscription_plans as p','p.id','s.plan_id')
    .select(['s.status','s.current_period_end','s.trial_started_at','s.trial_ends_at','p.slug as plan_slug'])
    .where('s.store_id','=',storeId).executeTakeFirst();
  const now = new Date();
  if (subscription) {
    if (subscription.status === 'active') return !subscription.current_period_end || subscription.current_period_end > now;
    if (subscription.status === 'trialing') {
      const endsAt = subscription.trial_ends_at ?? subscription.current_period_end;
      return !endsAt || endsAt > now;
    }
    return false;
  }
  const storeOwner = await db.selectFrom('stores as s').innerJoin('organisations as org','org.id','s.organisation_id')
    .select('org.owner_id').where('s.id','=',storeId).executeTakeFirst();
  if (!storeOwner) return false;
  const trial = await db.selectFrom('platform_trial_accounts').select('trial_ends_at').where('user_id','=',storeOwner.owner_id).executeTakeFirst();
  return !trial || trial.trial_ends_at > now;
}
