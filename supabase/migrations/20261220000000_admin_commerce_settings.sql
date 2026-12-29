create table public.shipping_zones (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  country_codes text[] not null default '{}',
  regions text[] not null default '{}',
  active boolean not null default true,
  position integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, store_id)
);
create index shipping_zones_store_idx on public.shipping_zones(store_id, position);
alter table public.shipping_zones enable row level security;
create policy shipping_zones_read on public.shipping_zones for select to authenticated
  using (app.has_permission(store_id, 'settings:read'));
create policy shipping_zones_write on public.shipping_zones for all to authenticated
  using (app.has_permission(store_id, 'settings:write')) with check (app.has_permission(store_id, 'settings:write'));

create table public.shipping_rates (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  zone_id uuid not null,
  name text not null check (char_length(name) between 1 and 120),
  rate_type text not null check (rate_type in ('flat', 'free', 'price', 'weight')),
  price_cents bigint not null default 0 check (price_cents >= 0),
  min_order_cents bigint check (min_order_cents is null or min_order_cents >= 0),
  max_order_cents bigint check (max_order_cents is null or max_order_cents >= 0),
  min_weight_grams integer check (min_weight_grams is null or min_weight_grams >= 0),
  max_weight_grams integer check (max_weight_grams is null or max_weight_grams >= 0),
  delivery_estimate text not null default '' check (char_length(delivery_estimate) <= 200),
  active boolean not null default true,
  position integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (zone_id, store_id) references public.shipping_zones(id, store_id) on delete cascade,
  check (max_order_cents is null or min_order_cents is null or max_order_cents >= min_order_cents),
  check (max_weight_grams is null or min_weight_grams is null or max_weight_grams >= min_weight_grams)
);
create index shipping_rates_zone_idx on public.shipping_rates(store_id, zone_id, position);
alter table public.shipping_rates enable row level security;
create policy shipping_rates_read on public.shipping_rates for select to authenticated
  using (app.has_permission(store_id, 'settings:read'));
create policy shipping_rates_write on public.shipping_rates for all to authenticated
  using (app.has_permission(store_id, 'settings:write')) with check (app.has_permission(store_id, 'settings:write'));

create table public.shipping_packages (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  package_type text not null check (package_type in ('box', 'envelope', 'soft_pack', 'other')),
  length_mm integer not null default 0 check (length_mm >= 0),
  width_mm integer not null default 0 check (width_mm >= 0),
  height_mm integer not null default 0 check (height_mm >= 0),
  weight_grams integer not null default 0 check (weight_grams >= 0),
  is_default boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index shipping_packages_one_default on public.shipping_packages(store_id) where is_default;
alter table public.shipping_packages enable row level security;
create policy shipping_packages_read on public.shipping_packages for select to authenticated
  using (app.has_permission(store_id, 'settings:read'));
create policy shipping_packages_write on public.shipping_packages for all to authenticated
  using (app.has_permission(store_id, 'settings:write')) with check (app.has_permission(store_id, 'settings:write'));

create table public.store_navigation_menus (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  location text not null default 'custom' check (location in ('main', 'footer', 'customer', 'mobile', 'custom')),
  items jsonb not null default '[]'::jsonb check (jsonb_typeof(items) = 'array'),
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, name)
);
create unique index store_navigation_one_primary on public.store_navigation_menus(store_id) where is_primary;
create index store_navigation_store_idx on public.store_navigation_menus(store_id, location, name);
alter table public.store_navigation_menus enable row level security;
create policy store_navigation_read on public.store_navigation_menus for select to authenticated
  using (app.has_permission(store_id, 'settings:read'));
create policy store_navigation_write on public.store_navigation_menus for all to authenticated
  using (app.has_permission(store_id, 'settings:write')) with check (app.has_permission(store_id, 'settings:write'));
