update public.platform_subscription_plans
set active = false, updated_at = now()
where slug = 'enterprise';

delete from public.platform_subscription_plans as plan
where plan.slug = 'enterprise'
  and not exists (
    select 1 from public.platform_subscriptions as subscription
    where subscription.plan_id = plan.id
  );
