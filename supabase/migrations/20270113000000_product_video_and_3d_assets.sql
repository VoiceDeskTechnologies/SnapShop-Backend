create table public.product_assets (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  product_id uuid not null,
  asset_type text not null check (asset_type in ('video', 'model')),
  object_key text not null unique,
  file_name text not null,
  content_type text not null,
  size_bytes bigint not null check (size_bytes > 0),
  status text not null default 'uploading' check (status in ('uploading', 'ready')),
  created_at timestamptz not null default now(),
  foreign key (product_id, store_id) references public.products(id, store_id) on delete cascade
);

create index product_assets_store_product_idx on public.product_assets(store_id, product_id, asset_type, status);
alter table public.product_assets enable row level security;

create policy product_assets_read on public.product_assets for select to authenticated
  using (app.has_permission(store_id, 'products:read'));
create policy product_assets_write on public.product_assets for all to authenticated
  using (app.has_permission(store_id, 'products:write'))
  with check (app.has_permission(store_id, 'products:write'));
