alter table public.product_variants
  add constraint product_variants_id_product_store_unique unique (id, product_id, store_id);

create table public.product_variant_images (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  product_id uuid not null,
  variant_id uuid not null unique,
  image_data bytea not null,
  alt text not null default '',
  created_at timestamptz not null default now(),
  foreign key (product_id,store_id) references public.products(id,store_id) on delete cascade,
  foreign key (variant_id,product_id,store_id) references public.product_variants(id,product_id,store_id) on delete cascade
);
alter table public.product_variant_images enable row level security;

insert into public.ai_operation_costs(operation,credits,enabled)
values ('product_description',2,true)
on conflict(operation) do nothing;
