-- A single 14 day platform trial starts when the auth account is created.
-- The dates are retained on each store subscription for support and admin visibility.
create table public.platform_trial_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  trial_started_at timestamptz not null default now(),
  trial_ends_at timestamptz not null default (now() + interval '14 days'),
  claimed_store_id uuid references public.stores(id) on delete set null,
  created_at timestamptz not null default now(),
  check (trial_ends_at = trial_started_at + interval '14 days')
);

insert into public.platform_subscription_plans (slug,name,monthly_price_cents,annual_price_cents,currency,active,features)
values ('free-trial','14 day free trial',0,0,'USD',false,'[]'::jsonb)
on conflict (slug) do nothing;

insert into public.platform_plan_entitlements (plan_id,store_limit,staff_limit,monthly_ai_credits,transaction_fee_basis_points)
select id,1,0,100,0 from public.platform_subscription_plans where slug='free-trial'
on conflict (plan_id) do nothing;

alter table public.platform_subscriptions
  add column trial_started_at timestamptz,
  add column trial_ends_at timestamptz;

create function app.initialize_platform_trial() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.platform_trial_accounts (user_id, trial_started_at, trial_ends_at)
  values (new.id, now(), now() + interval '14 days')
  on conflict (user_id) do nothing;
  return new;
end $$;

create trigger on_auth_user_platform_trial after insert on auth.users
  for each row execute function app.initialize_platform_trial();

-- Accounts created before this release keep their existing access. New accounts
-- receive their trial through the auth.users trigger above.

drop function app.create_store_for_user(uuid,text,text,text,text,text);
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

alter table public.platform_trial_accounts enable row level security;
create policy platform_trial_accounts_owner_read on public.platform_trial_accounts
  for select to authenticated using (user_id = auth.uid());
revoke all on public.platform_trial_accounts from anon, authenticated;
grant select on public.platform_trial_accounts to authenticated;
