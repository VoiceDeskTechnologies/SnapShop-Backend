create table if not exists public.payment_provider_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('stripe','paypal')),
  event_id text not null check (length(event_id) between 1 and 255),
  event_type text not null check (length(event_type) between 1 and 120),
  store_id uuid references public.stores(id) on delete set null,
  status text not null default 'processing' check (status in ('processing','processed','failed')),
  processing_error text,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (provider, event_id)
);

create index if not exists payment_provider_events_received_idx
  on public.payment_provider_events (received_at desc);

alter table public.stripe_store_payments
  add column if not exists refunded_amount_cents bigint not null default 0 check (refunded_amount_cents >= 0);
alter table public.stripe_store_payments drop constraint if exists stripe_store_payments_status_check;
alter table public.stripe_store_payments add constraint stripe_store_payments_status_check
  check (status in ('created','succeeded','failed','partially_refunded','refunded'));

alter table public.paypal_transactions
  add column if not exists refunded_amount_cents bigint not null default 0 check (refunded_amount_cents >= 0);
alter table public.paypal_transactions drop constraint if exists paypal_transactions_status_check;
alter table public.paypal_transactions add constraint paypal_transactions_status_check
  check (status in ('created','approved','captured','failed','partially_refunded','refunded'));

alter table public.orders
  add column if not exists dispute_provider text,
  add column if not exists dispute_id text,
  add column if not exists dispute_status text,
  add column if not exists dispute_amount_cents bigint,
  add constraint orders_dispute_status_check check (dispute_status is null or dispute_status in ('needs_response','under_review','won','lost','closed'));

alter table public.platform_subscriptions
  add column if not exists stripe_customer_id text,
  add column if not exists stripe_subscription_id text,
  add column if not exists cancel_at_period_end boolean not null default false,
  add column if not exists payment_provider text;
create unique index if not exists platform_subscriptions_stripe_id_idx
  on public.platform_subscriptions (stripe_subscription_id) where stripe_subscription_id is not null;
create unique index if not exists platform_subscriptions_stripe_customer_idx
  on public.platform_subscriptions (stripe_customer_id) where stripe_customer_id is not null;

create table if not exists public.payment_provider_refunds (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('stripe','paypal')),
  refund_id text not null,
  store_id uuid not null references public.stores(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  amount_cents bigint not null check (amount_cents > 0),
  currency char(3) not null,
  created_at timestamptz not null default now(),
  unique (provider, refund_id)
);
alter table public.payment_provider_refunds enable row level security;
revoke all on public.payment_provider_refunds from anon, authenticated;

alter table public.payment_provider_events enable row level security;
revoke all on public.payment_provider_events from anon, authenticated;
