create table public.storefront_hero_images (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  image_data bytea not null,
  created_at timestamptz not null default now()
);

create index storefront_hero_images_store_id_idx on public.storefront_hero_images (store_id);
alter table public.storefront_hero_images enable row level security;
