create unique index orders_store_id_id_unique on public.orders (store_id, id);
create unique index order_items_store_id_id_unique on public.order_items (store_id, id);

create table public.order_fulfillments (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  tracking_company text,
  tracking_number text,
  tracking_url text,
  created_at timestamptz not null default now(),
  unique (store_id, id),
  foreign key (store_id, order_id) references public.orders(store_id, id) on delete cascade
);

create index order_fulfillments_order_idx on public.order_fulfillments (store_id, order_id, created_at desc);

create table public.order_fulfillment_items (
  store_id uuid not null references public.stores(id) on delete cascade,
  fulfillment_id uuid not null,
  order_item_id uuid not null,
  quantity integer not null check (quantity > 0),
  primary key (fulfillment_id, order_item_id),
  foreign key (store_id, fulfillment_id) references public.order_fulfillments(store_id, id) on delete cascade,
  foreign key (store_id, order_item_id) references public.order_items(store_id, id) on delete cascade
);

alter table public.order_fulfillments enable row level security;
alter table public.order_fulfillment_items enable row level security;
-- Fulfillment changes are performed through the permission-checked store API.
