-- Extend store provisioning so the address collected during signup becomes the
-- initial store location. Safe for databases that already applied the trial migration.
-- Give merchants already registered before this rollout the same first 14-day
-- window, and leave active paid assignments untouched.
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

drop function if exists app.create_store_for_user(uuid,text,text,text,text,text);
create or replace function app.create_store_for_user(
  p_user uuid, p_name text, p_slug text, p_currency text default 'USD',
  p_country text default null, p_timezone text default 'UTC', p_business_address jsonb default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid;
  v_store uuid;
  v_owner_role uuid;
  v_trial record;
  v_paid record;
  v_trial_plan uuid;
  v_has_trial boolean := false;
begin
  select id into v_owner_role from roles where store_id is null and name = 'Owner';
  insert into organisations (name, owner_id) values (p_name, p_user) returning id into v_org;
  insert into stores (organisation_id, name, slug, currency, country, timezone)
    values (v_org, p_name, p_slug, upper(p_currency), p_country, p_timezone) returning id into v_store;
  insert into store_memberships (store_id, user_id, role_id) values (v_store, p_user, v_owner_role);
  insert into locations (store_id, name, address, is_default) values (v_store, 'Main location', coalesce(p_business_address,'{}'::jsonb), true);
  insert into store_domains (store_id, hostname, is_primary, status, verified_at)
    values (v_store, p_slug || '.snapshop.app', true, 'verified', now());
  insert into storefronts (store_id) values (v_store);
  insert into audit_logs (store_id, actor_id, action, entity_type, entity_id)
    values (v_store, p_user, 'store.created', 'store', v_store::text);

  select sub.plan_id,sub.billing_interval,sub.current_period_end into v_paid
    from platform_subscriptions sub
    join stores existing_store on existing_store.id = sub.store_id
    join organisations existing_org on existing_org.id = existing_store.organisation_id
    where existing_org.owner_id = p_user and sub.status = 'active'
      and (sub.current_period_end is null or sub.current_period_end > now())
    order by sub.updated_at desc limit 1;
  if found then
    insert into platform_subscriptions (store_id,plan_id,status,billing_interval,started_at,current_period_end,updated_by)
    values (v_store,v_paid.plan_id,'active',v_paid.billing_interval,now(),v_paid.current_period_end,p_user)
    on conflict (store_id) do nothing;
  else
    select user_id, trial_started_at, trial_ends_at, claimed_store_id
      into v_trial from platform_trial_accounts where user_id = p_user for update;
    v_has_trial := found;
  end if;
  if v_has_trial then
    select id into v_trial_plan from platform_subscription_plans where slug = 'free-trial';
    insert into platform_subscriptions (store_id,plan_id,status,billing_interval,started_at,current_period_end,trial_started_at,trial_ends_at,updated_by)
    values (v_store,v_trial_plan,'trialing','monthly',v_trial.trial_started_at,v_trial.trial_ends_at,v_trial.trial_started_at,v_trial.trial_ends_at,p_user)
    on conflict (store_id) do nothing;
    update platform_trial_accounts set claimed_store_id = coalesce(claimed_store_id,v_store) where user_id = p_user;
  end if;
  return v_store;
end $$;
revoke all on function app.create_store_for_user(uuid,text,text,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function app.create_store_for_user(uuid,text,text,text,text,text,jsonb) to service_role;
