create table public.storefront_media_assets (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  collection_id uuid,
  usage text not null check (usage in ('hero','logo','section','collection')),
  media_type text not null check (media_type in ('image','video')),
  object_key text not null unique,
  file_name text not null,
  content_type text not null,
  size_bytes bigint not null check (size_bytes > 0),
  alt text not null default '',
  status text not null default 'uploading' check (status in ('uploading','ready')),
  created_at timestamptz not null default now(),
  unique (id, store_id),
  foreign key (collection_id, store_id) references public.collections(id, store_id) on delete cascade
);
create index storefront_media_store_created_idx on public.storefront_media_assets(store_id, created_at desc);
alter table public.storefront_media_assets enable row level security;
create policy storefront_media_read on public.storefront_media_assets for select to authenticated
  using (app.has_permission(store_id, 'themes:manage') or app.has_permission(store_id, 'products:read'));
create policy storefront_media_write on public.storefront_media_assets for all to authenticated
  using (app.has_permission(store_id, 'themes:manage') or app.has_permission(store_id, 'products:write'))
  with check (app.has_permission(store_id, 'themes:manage') or app.has_permission(store_id, 'products:write'));

alter table public.collections add column image_asset_id uuid;

alter table public.product_images alter column image_data drop not null;
alter table public.product_images add column object_key text unique;
alter table public.product_images add column content_type text;
alter table public.product_images add column size_bytes bigint;
alter table public.product_images add column status text not null default 'ready' check (status in ('uploading','ready'));

alter table public.product_variant_images alter column image_data drop not null;
alter table public.product_variant_images add column object_key text unique;
alter table public.product_variant_images add column content_type text;

alter table public.product_assets drop constraint if exists product_assets_asset_type_check;
alter table public.product_assets add constraint product_assets_asset_type_check check (asset_type in ('image','video','model'));
alter table public.product_assets add column position integer check (position between 0 and 6);
alter table public.product_assets add column alt text not null default '';
alter table public.product_assets add column variant_id uuid;
alter table public.product_assets add constraint product_assets_variant_store_fk
  foreign key (variant_id, product_id, store_id) references public.product_variants(id, product_id, store_id) on delete cascade;
alter table public.product_assets add constraint product_assets_image_target_check
  check (asset_type <> 'image' or ((position is not null) <> (variant_id is not null)));
