-- PayPal one-time checkout, merchant onboarding, paid theme entitlements, and discount codes.
alter table public.orders
  add column if not exists first_name text,
  add column if not exists last_name text,
  add column if not exists phone text,
  add column if not exists shipping_address jsonb,
  add column if not exists discount_code text,
  add column if not exists paypal_order_id text unique,
  add column if not exists paypal_capture_id text unique,
  add column if not exists paid_at timestamptz;

create table public.store_paypal_accounts (
  store_id uuid primary key references public.stores(id) on delete cascade,
  merchant_id text,
  onboarding_tracking_id uuid not null default gen_random_uuid() unique,
  status text not null default 'not_connected' check (status in ('not_connected', 'pending', 'connected', 'restricted')),
  payments_receivable boolean not null default false,
  primary_email_confirmed boolean not null default false,
  enabled_for_checkout boolean not null default false,
  merchant_email text,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
alter table public.store_paypal_accounts enable row level security;
create policy store_paypal_accounts_read on public.store_paypal_accounts for select to authenticated
  using (app.has_permission(store_id, 'settings:read'));
create policy store_paypal_accounts_write on public.store_paypal_accounts for all to authenticated
  using (app.has_permission(store_id, 'settings:write')) with check (app.has_permission(store_id, 'settings:write'));

create table public.discount_codes (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  code text not null check (char_length(code) between 2 and 40),
  discount_type text not null check (discount_type in ('percentage', 'fixed')),
  value integer not null check (value > 0),
  currency char(3),
  minimum_subtotal_cents bigint not null default 0 check (minimum_subtotal_cents >= 0),
  usage_limit integer check (usage_limit is null or usage_limit > 0),
  usage_count integer not null default 0 check (usage_count >= 0),
  starts_at timestamptz,
  expires_at timestamptz,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, code),
  check (discount_type <> 'percentage' or value <= 10000)
);
create index discount_codes_store_idx on public.discount_codes(store_id, active);
alter table public.discount_codes enable row level security;
create policy discount_codes_read on public.discount_codes for select to authenticated
  using (app.has_permission(store_id, 'marketing:write'));
create policy discount_codes_write on public.discount_codes for all to authenticated
  using (app.has_permission(store_id, 'marketing:write')) with check (app.has_permission(store_id, 'marketing:write'));

create table public.paypal_transactions (
  id uuid primary key default gen_random_uuid(),
  purpose text not null check (purpose in ('store_order', 'theme_purchase', 'plan_purchase')),
  store_id uuid references public.stores(id) on delete set null,
  order_id uuid references public.orders(id) on delete set null,
  theme_id uuid references public.themes(id) on delete set null,
  plan_id uuid references public.platform_subscription_plans(id) on delete set null,
  buyer_user_id uuid references auth.users(id) on delete set null,
  paypal_merchant_id text,
  paypal_order_id text not null unique,
  paypal_capture_id text unique,
  currency char(3) not null,
  amount_cents bigint not null check (amount_cents >= 0),
  status text not null default 'created' check (status in ('created', 'approved', 'captured', 'failed', 'refunded')),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index paypal_transactions_store_idx on public.paypal_transactions(store_id, created_at desc);
create index paypal_transactions_buyer_idx on public.paypal_transactions(buyer_user_id, created_at desc);
alter table public.paypal_transactions enable row level security;

create table public.store_theme_purchases (
  store_id uuid not null references public.stores(id) on delete cascade,
  theme_id uuid not null references public.themes(id) on delete cascade,
  transaction_id uuid not null references public.paypal_transactions(id),
  purchased_at timestamptz not null default now(),
  primary key (store_id, theme_id)
);
alter table public.store_theme_purchases enable row level security;
create policy store_theme_purchases_read on public.store_theme_purchases for select to authenticated
  using (app.has_permission(store_id, 'themes:manage'));
