create table if not exists public.store_stripe_accounts (
  store_id uuid primary key references public.stores(id) on delete cascade,
  account_id text not null unique,
  enabled_for_checkout boolean not null default false,
  charges_enabled boolean not null default false,
  payouts_enabled boolean not null default false,
  details_submitted boolean not null default false,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table if not exists public.stripe_store_payments (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  payment_intent_id text not null unique,
  amount_cents bigint not null,
  currency text not null,
  status text not null default 'created' check (status in ('created','succeeded','failed')),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists stripe_store_payments_store_order_idx on public.stripe_store_payments(store_id, order_id);

alter table public.orders
  add column if not exists payment_method text,
  add column if not exists payment_details jsonb;
