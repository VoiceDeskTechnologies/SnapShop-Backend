-- Backfill accounts present before trials launched without altering active paid plans.
insert into public.platform_trial_accounts (user_id,trial_started_at,trial_ends_at,claimed_store_id)
select u.id,now(),now()+interval '14 days',(
  select s.id from public.stores s join public.organisations o on o.id=s.organisation_id
  where o.owner_id=u.id order by s.created_at limit 1
)
from auth.users u
on conflict (user_id) do nothing;

update public.platform_subscriptions
set trial_started_at=now(),trial_ends_at=now()+interval '14 days',current_period_end=now()+interval '14 days'
where status='trialing' and trial_ends_at is null;

insert into public.platform_subscriptions (store_id,plan_id,status,billing_interval,started_at,current_period_end,trial_started_at,trial_ends_at,updated_by)
select s.id,plan.id,'trialing','monthly',trial.trial_started_at,trial.trial_ends_at,trial.trial_started_at,trial.trial_ends_at,trial.user_id
from public.stores s
join public.organisations org on org.id=s.organisation_id
join public.platform_trial_accounts trial on trial.user_id=org.owner_id
join public.platform_subscription_plans plan on plan.slug='free-trial'
where not exists (select 1 from public.platform_subscriptions existing where existing.store_id=s.id);
