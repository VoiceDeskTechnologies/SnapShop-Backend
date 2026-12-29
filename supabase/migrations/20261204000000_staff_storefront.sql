-- Mutations to sensitive settings must go through the authorized API.
drop policy stores_settings_update on public.stores;
drop policy store_domains_write on public.store_domains;
drop policy store_domains_read on public.store_domains;
create policy store_domains_read on public.store_domains for select to authenticated
  using (app.has_permission(store_id, 'domains:write'));
update public.store_domains set status = 'pending', verified_at = null, is_primary = false
where hostname like '%.snapshop.app';

create table public.staff_invitations (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  email text not null,
  role_id uuid not null references public.roles(id),
  token_hash text not null unique,
  invited_by uuid not null references public.profiles(id),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.staff_invitations enable row level security;
create policy staff_invitations_read on public.staff_invitations for select to authenticated
  using (app.has_permission(store_id, 'staff:read'));

create table public.storefronts (
  store_id uuid primary key references public.stores(id) on delete cascade,
  draft jsonb not null default '{"headline":"Welcome to our store","description":""}'::jsonb,
  published jsonb,
  published_at timestamptz
);
alter table public.storefronts enable row level security;
create policy storefronts_read on public.storefronts for select to authenticated
  using (app.has_permission(store_id, 'themes:manage'));

-- A reserved hostname is not proof of DNS, TLS, or hosting provisioning.
create or replace function app.create_store_for_user(
  p_user uuid, p_name text, p_slug text, p_currency text default 'USD',
  p_country text default null, p_timezone text default 'UTC'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid;
  v_store uuid;
  v_owner_role uuid;
begin
  select id into v_owner_role from roles where store_id is null and name = 'Owner';
  insert into organisations (name, owner_id) values (p_name, p_user) returning id into v_org;
  insert into stores (organisation_id, name, slug, currency, country, timezone)
    values (v_org, p_name, p_slug, upper(p_currency), p_country, p_timezone) returning id into v_store;
  insert into store_memberships (store_id, user_id, role_id) values (v_store, p_user, v_owner_role);
  insert into locations (store_id, name, is_default) values (v_store, 'Main location', true);
  insert into store_domains (store_id, hostname) values (v_store, p_slug || '.snapshop.app');
  insert into storefronts (store_id) values (v_store);
  insert into audit_logs (store_id, actor_id, action, entity_type, entity_id)
    values (v_store, p_user, 'store.created', 'store', v_store::text);
  return v_store;
end $$;

insert into public.storefronts (store_id) select id from public.stores on conflict do nothing;
