alter table public.products add constraint products_id_store_id_unique unique (id, store_id);

create table public.product_images (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  product_id uuid not null unique,
  image_data bytea not null,
  alt text not null default '',
  created_at timestamptz not null default now(),
  foreign key (product_id, store_id) references public.products(id, store_id) on delete cascade
);

alter table public.product_images enable row level security;
