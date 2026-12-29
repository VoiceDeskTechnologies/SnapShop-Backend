insert into public.permissions (key, description)
values ('snapbot:use', 'Use SnapBot AI')
on conflict (key) do nothing;

insert into public.role_permissions (role_id, permission_key)
select r.id, 'snapbot:use'
from public.roles r
where r.store_id is null and r.name in ('Owner', 'Admin')
on conflict do nothing;

create table public.platform_plan_entitlements (
  plan_id uuid primary key references public.platform_subscription_plans(id) on delete cascade,
  store_limit integer not null check (store_limit > 0),
  staff_limit integer not null check (staff_limit >= 0),
  monthly_ai_credits integer check (monthly_ai_credits is null or monthly_ai_credits >= 0),
  transaction_fee_basis_points integer check (transaction_fee_basis_points is null or transaction_fee_basis_points between 0 and 10000),
  feature_flags jsonb not null default '{}'::jsonb check (jsonb_typeof(feature_flags) = 'object'),
  updated_at timestamptz not null default now()
);

update public.platform_subscription_plans set
  monthly_price_cents = case slug when 'launch' then 1999 when 'grow' then 4999 when 'scale' then 9999 else monthly_price_cents end,
  annual_price_cents = case slug when 'launch' then 23988 when 'grow' then 59988 when 'scale' then 119988 else annual_price_cents end,
  features = case slug
    when 'launch' then '["One online store", "Product, inventory, customer and order workspace", "Storefront editor and free themes", "Core store analytics"]'::jsonb
    when 'grow' then '["Everything in Launch", "Up to 3 stores", "Up to 5 staff accounts", "Marketing campaign drafts"]'::jsonb
    when 'scale' then '["Everything in Grow", "Up to 10 stores", "Up to 15 staff accounts", "Expanded reporting tools"]'::jsonb
    else features end,
  updated_at = now()
where slug in ('launch', 'grow', 'scale');

insert into public.platform_plan_entitlements (plan_id, store_limit, staff_limit, monthly_ai_credits, transaction_fee_basis_points)
select id,
  case slug when 'launch' then 1 when 'grow' then 3 when 'scale' then 10 end,
  case slug when 'launch' then 0 when 'grow' then 5 when 'scale' then 15 end,
  null,
  null
from public.platform_subscription_plans where slug in ('launch', 'grow', 'scale')
on conflict (plan_id) do update set
  store_limit = excluded.store_limit,
  staff_limit = excluded.staff_limit,
  updated_at = now();

create table public.snapbot_conversations (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  created_by uuid not null references auth.users(id) on delete cascade,
  title text not null default 'New conversation' check (char_length(title) between 1 and 160),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index snapbot_conversations_store_updated_idx on public.snapbot_conversations (store_id, updated_at desc);
alter table public.snapbot_conversations enable row level security;
create policy snapbot_conversations_member_read on public.snapbot_conversations for select to authenticated
  using (app.has_permission(store_id, 'snapbot:use'));

create table public.snapbot_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.snapbot_conversations(id) on delete cascade,
  store_id uuid not null references public.stores(id) on delete cascade,
  author_user_id uuid references auth.users(id) on delete set null,
  role text not null check (role in ('user', 'assistant', 'system')),
  content text not null check (char_length(content) between 1 and 20000),
  provider text,
  model text,
  input_tokens integer,
  output_tokens integer,
  created_at timestamptz not null default now()
);
create index snapbot_messages_conversation_created_idx on public.snapbot_messages (conversation_id, created_at);
alter table public.snapbot_messages enable row level security;
create policy snapbot_messages_member_read on public.snapbot_messages for select to authenticated
  using (app.has_permission(store_id, 'snapbot:use'));

create table public.ai_credit_balances (
  store_id uuid primary key references public.stores(id) on delete cascade,
  period_start timestamptz not null,
  period_end timestamptz not null,
  allowance integer not null check (allowance >= 0),
  available integer not null check (available >= 0),
  reserved integer not null default 0 check (reserved >= 0),
  updated_at timestamptz not null default now(),
  check (period_end > period_start),
  check (available + reserved <= allowance)
);

create table public.ai_credit_ledger (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  actor_user_id uuid references auth.users(id) on delete set null,
  conversation_id uuid references public.snapbot_conversations(id) on delete set null,
  request_key text not null unique,
  operation text not null,
  credits integer not null check (credits > 0),
  status text not null check (status in ('reserved', 'consumed', 'refunded')),
  provider text,
  model text,
  usage_metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index ai_credit_ledger_store_created_idx on public.ai_credit_ledger (store_id, created_at desc);

create table public.ai_operation_costs (
  operation text primary key,
  credits integer not null check (credits > 0),
  enabled boolean not null default false,
  updated_at timestamptz not null default now()
);
