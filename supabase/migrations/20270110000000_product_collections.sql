create table public.collections (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  title text not null,
  handle text not null,
  description text not null default '',
  status text not null default 'draft' check (status in ('draft', 'active')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, handle),
  unique (id, store_id)
);

create table public.collection_products (
  store_id uuid not null references public.stores(id) on delete cascade,
  collection_id uuid not null,
  product_id uuid not null,
  position integer not null default 0,
  created_at timestamptz not null default now(),
  primary key (collection_id, product_id),
  foreign key (collection_id, store_id) references public.collections(id, store_id) on delete cascade,
  foreign key (product_id, store_id) references public.products(id, store_id) on delete cascade
);

create index collection_products_product_idx on public.collection_products(store_id, product_id);
alter table public.collections enable row level security;
alter table public.collection_products enable row level security;
