create table public.storefront_cart_items (
  store_id uuid not null references public.stores(id) on delete cascade,
  session_id uuid not null,
  line_key text not null,
  variant_id uuid,
  product_handle text,
  quantity integer not null check (quantity between 1 and 99),
  updated_at timestamptz not null default now(),
  primary key (store_id, session_id, line_key),
  check ((variant_id is not null) <> (product_handle is not null)),
  check (length(line_key) between 1 and 160)
);

create index storefront_cart_items_updated_at_idx on public.storefront_cart_items (updated_at);
alter table public.storefront_cart_items enable row level security;
-- Guest cart access is mediated by the public API, which validates the opaque session cookie and store ownership.
