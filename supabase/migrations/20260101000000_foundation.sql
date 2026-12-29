-- SnapShop foundation schema: identity, multi-store tenancy, RBAC, audit, catalogue, customers, orders.
-- Money is stored as integer minor units (cents). Every tenant table carries store_id and has RLS enabled.

create extension if not exists pgcrypto;

create schema if not exists app;

-- ---------------------------------------------------------------- identity
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  full_name text,
  avatar_url text,
  is_platform_admin boolean not null default false,
  created_at timestamptz not null default now()
);

create function app.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, full_name)
  values (new.id, coalesce(new.email, ''), new.raw_user_meta_data ->> 'full_name')
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function app.handle_new_user();

-- ---------------------------------------------------------------- tenancy
create table public.organisations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  owner_id uuid not null references public.profiles (id),
  created_at timestamptz not null default now()
);

create table public.stores (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  slug text not null unique check (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$'),
  currency char(3) not null default 'USD',
  country char(2),
  timezone text not null default 'UTC',
  locale text not null default 'en',
  status text not null default 'active' check (status in ('active', 'paused', 'closed')),
  next_order_number integer not null default 1001,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index stores_org_idx on public.stores (organisation_id);

create table public.permissions (
  key text primary key,
  description text not null
);

create table public.roles (
  id uuid primary key default gen_random_uuid(),
  store_id uuid references public.stores (id) on delete cascade, -- null = platform-defined system role
  name text not null,
  is_system boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index roles_unique_name on public.roles (coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));

create table public.role_permissions (
  role_id uuid not null references public.roles (id) on delete cascade,
  permission_key text not null references public.permissions (key) on delete cascade,
  primary key (role_id, permission_key)
);

create table public.store_memberships (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  role_id uuid not null references public.roles (id),
  created_at timestamptz not null default now(),
  unique (store_id, user_id)
);
create index store_memberships_user_idx on public.store_memberships (user_id);

create table public.store_domains (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  hostname text not null unique,
  is_primary boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'verified', 'failed')),
  verification_token text not null default encode(gen_random_bytes(16), 'hex'),
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  check (status <> 'verified' or verified_at is not null)
);
create unique index store_domains_one_primary on public.store_domains (store_id) where is_primary;

create table public.locations (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  name text not null,
  address jsonb not null default '{}'::jsonb,
  is_default boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index locations_store_idx on public.locations (store_id);

-- ---------------------------------------------------------------- catalogue
create table public.products (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 255),
  handle text not null,
  description text not null default '',
  status text not null default 'draft' check (status in ('draft', 'active', 'archived')),
  product_type text not null default 'physical' check (product_type in ('physical', 'digital')),
  vendor text,
  tags text[] not null default '{}',
  seo jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, handle)
);

create table public.product_variants (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  title text not null default 'Default',
  sku text,
  barcode text,
  price_cents bigint not null check (price_cents >= 0),
  compare_at_price_cents bigint check (compare_at_price_cents >= 0),
  cost_cents bigint check (cost_cents >= 0),
  options jsonb not null default '{}'::jsonb,
  weight_grams integer check (weight_grams >= 0),
  position integer not null default 0,
  created_at timestamptz not null default now()
);
create index product_variants_product_idx on public.product_variants (product_id);
create unique index product_variants_sku_unique on public.product_variants (store_id, sku) where sku is not null;

create table public.inventory_levels (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  variant_id uuid not null references public.product_variants (id) on delete cascade,
  location_id uuid not null references public.locations (id) on delete cascade,
  available integer not null default 0,
  updated_at timestamptz not null default now(),
  unique (variant_id, location_id)
);

-- ---------------------------------------------------------------- customers & orders
create table public.customers (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  email text,
  first_name text,
  last_name text,
  phone text,
  tags text[] not null default '{}',
  accepts_marketing boolean not null default false,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index customers_store_email_unique on public.customers (store_id, lower(email)) where email is not null;

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  order_number integer not null,
  customer_id uuid references public.customers (id) on delete set null,
  email text,
  currency char(3) not null,
  subtotal_cents bigint not null default 0,
  discount_cents bigint not null default 0,
  shipping_cents bigint not null default 0,
  tax_cents bigint not null default 0,
  total_cents bigint not null default 0,
  payment_status text not null default 'pending'
    check (payment_status in ('pending', 'authorized', 'paid', 'partially_refunded', 'refunded', 'voided')),
  fulfilment_status text not null default 'unfulfilled'
    check (fulfilment_status in ('unfulfilled', 'partial', 'fulfilled', 'returned')),
  status text not null default 'open' check (status in ('open', 'cancelled', 'closed')),
  placed_at timestamptz not null default now(),
  unique (store_id, order_number)
);
create index orders_store_placed_idx on public.orders (store_id, placed_at desc);

create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  order_id uuid not null references public.orders (id) on delete cascade,
  variant_id uuid references public.product_variants (id) on delete set null,
  title text not null,
  sku text,
  quantity integer not null check (quantity > 0),
  unit_price_cents bigint not null check (unit_price_cents >= 0)
);
create index order_items_order_idx on public.order_items (order_id);

-- ---------------------------------------------------------------- platform support tables
create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  store_id uuid references public.stores (id) on delete cascade,
  actor_id uuid references public.profiles (id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index audit_logs_store_idx on public.audit_logs (store_id, created_at desc);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  user_id uuid references public.profiles (id) on delete cascade, -- null = visible to whole store
  title text not null,
  body text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index notifications_store_idx on public.notifications (store_id, created_at desc);

create table public.analytics_events (
  id bigint generated always as identity primary key,
  store_id uuid not null references public.stores (id) on delete cascade,
  type text not null check (type in ('page_view', 'product_view', 'add_to_cart', 'checkout_started', 'order_placed')),
  session_id text not null,
  properties jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index analytics_events_store_idx on public.analytics_events (store_id, created_at desc);

-- ---------------------------------------------------------------- permissions seed
insert into public.permissions (key, description) values
  ('products:read', 'View products'), ('products:write', 'Create, edit and delete products'),
  ('orders:read', 'View orders'), ('orders:write', 'Edit, refund and cancel orders'),
  ('customers:read', 'View customers'), ('customers:write', 'Edit customers'),
  ('analytics:read', 'View analytics'),
  ('settings:read', 'View settings'), ('settings:write', 'Change store settings'),
  ('staff:read', 'View staff'), ('staff:write', 'Manage staff and roles'),
  ('domains:write', 'Manage domains'),
  ('themes:manage', 'Manage themes and the website editor'),
  ('marketing:write', 'Manage marketing and discounts'),
  ('apps:manage', 'Install and manage apps'),
  ('audit:read', 'View audit logs'),
  ('billing:manage', 'Manage subscription and billing'),
  ('store:delete', 'Close or transfer the store');

with r as (
  insert into public.roles (store_id, name, is_system) values
    (null, 'Owner', true), (null, 'Admin', true), (null, 'Staff', true)
  returning id, name
)
insert into public.role_permissions (role_id, permission_key)
select r.id, p.key from r join public.permissions p on
  r.name = 'Owner'
  or (r.name = 'Admin' and p.key not in ('billing:manage', 'store:delete'))
  or (r.name = 'Staff' and p.key in ('products:read', 'products:write', 'orders:read', 'orders:write', 'customers:read', 'customers:write'));

-- ---------------------------------------------------------------- authorization helpers (used by RLS)
create function app.is_store_member(p_store uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from store_memberships where store_id = p_store and user_id = auth.uid());
$$;

create function app.has_permission(p_store uuid, p_permission text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from store_memberships m
    join role_permissions rp on rp.role_id = m.role_id
    where m.store_id = p_store and m.user_id = auth.uid() and rp.permission_key = p_permission
  );
$$;

-- ---------------------------------------------------------------- store provisioning (service role only)
create function app.create_store_for_user(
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
  insert into store_domains (store_id, hostname, is_primary, status, verified_at)
    values (v_store, p_slug || '.snapshop.app', true, 'verified', now());
  insert into audit_logs (store_id, actor_id, action, entity_type, entity_id)
    values (v_store, p_user, 'store.created', 'store', v_store::text);
  return v_store;
end $$;

create function app.next_order_number(p_store uuid) returns integer
language sql security definer set search_path = public as $$
  update stores set next_order_number = next_order_number + 1 where id = p_store
  returning next_order_number - 1;
$$;

revoke all on function app.create_store_for_user(uuid, text, text, text, text, text) from public, anon, authenticated;
revoke all on function app.next_order_number(uuid) from public, anon, authenticated;
grant usage on schema app to anon, authenticated, service_role;
grant execute on function app.is_store_member(uuid), app.has_permission(uuid, text) to authenticated;

-- ---------------------------------------------------------------- Row Level Security
alter table public.profiles enable row level security;
create policy profiles_self_read on public.profiles for select to authenticated using (id = auth.uid());
create policy profiles_self_update on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid() and is_platform_admin = (select p.is_platform_admin from public.profiles p where p.id = auth.uid()));

alter table public.organisations enable row level security;
create policy organisations_owner_read on public.organisations for select to authenticated using (owner_id = auth.uid());

alter table public.stores enable row level security;
create policy stores_member_read on public.stores for select to authenticated using (app.is_store_member(id));
create policy stores_settings_update on public.stores for update to authenticated
  using (app.has_permission(id, 'settings:write')) with check (app.has_permission(id, 'settings:write'));

alter table public.permissions enable row level security;
create policy permissions_read on public.permissions for select to authenticated using (true);

alter table public.roles enable row level security;
create policy roles_read on public.roles for select to authenticated
  using (store_id is null or app.is_store_member(store_id));

alter table public.role_permissions enable row level security;
create policy role_permissions_read on public.role_permissions for select to authenticated using (
  exists (select 1 from public.roles r where r.id = role_id and (r.store_id is null or app.is_store_member(r.store_id)))
);

alter table public.store_memberships enable row level security;
create policy memberships_read on public.store_memberships for select to authenticated
  using (user_id = auth.uid() or app.has_permission(store_id, 'staff:read'));

alter table public.audit_logs enable row level security;
create policy audit_logs_read on public.audit_logs for select to authenticated
  using (store_id is not null and app.has_permission(store_id, 'audit:read'));

alter table public.notifications enable row level security;
create policy notifications_read on public.notifications for select to authenticated
  using (app.is_store_member(store_id) and (user_id is null or user_id = auth.uid()));
create policy notifications_mark_read on public.notifications for update to authenticated
  using (app.is_store_member(store_id) and (user_id is null or user_id = auth.uid()))
  with check (app.is_store_member(store_id) and (user_id is null or user_id = auth.uid()));

-- Tenant tables: select by permission, write by permission. Table => (read permission, write permission).
do $$
declare
  t record;
begin
  for t in select * from (values
    ('store_domains', 'settings:read', 'domains:write'),
    ('locations', 'settings:read', 'settings:write'),
    ('products', 'products:read', 'products:write'),
    ('product_variants', 'products:read', 'products:write'),
    ('inventory_levels', 'products:read', 'products:write'),
    ('customers', 'customers:read', 'customers:write'),
    ('orders', 'orders:read', 'orders:write'),
    ('order_items', 'orders:read', 'orders:write'),
    ('analytics_events', 'analytics:read', 'settings:write')
  ) as v(tbl, read_perm, write_perm) loop
    execute format('alter table public.%I enable row level security', t.tbl);
    execute format('create policy %I on public.%I for select to authenticated using (app.has_permission(store_id, %L))',
      t.tbl || '_read', t.tbl, t.read_perm);
    if t.tbl <> 'analytics_events' then
      execute format('create policy %I on public.%I for all to authenticated using (app.has_permission(store_id, %L)) with check (app.has_permission(store_id, %L))',
        t.tbl || '_write', t.tbl, t.write_perm, t.write_perm);
    end if;
  end loop;
end $$;
