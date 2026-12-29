create table if not exists public.financial_ledger_accounts (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  account_code text not null check (account_code ~ '^[a-z][a-z0-9_]{1,63}$'),
  account_name text not null,
  account_type text not null check (account_type in ('asset','liability','revenue','expense','equity')),
  normal_side text not null check (normal_side in ('debit','credit')),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz not null default now(),
  unique (store_id, account_code, currency),
  unique (id, store_id)
);

create table if not exists public.financial_ledger_transactions (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  idempotency_key text not null check (length(idempotency_key) between 1 and 200),
  event_type text not null check (event_type in ('payment_captured','payment_cleared','refund','chargeback','fee','payout_reserved','payout_submitted','payout_paid','payout_failed','payout_reversed','adjustment','reversal')),
  provider text not null,
  provider_reference text,
  order_id uuid references public.orders(id) on delete set null,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  occurred_at timestamptz not null,
  reversal_of uuid,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (store_id, idempotency_key),
  unique (id, store_id),
  foreign key (reversal_of, store_id) references public.financial_ledger_transactions(id, store_id)
);

create table if not exists public.financial_ledger_entries (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null,
  transaction_id uuid not null,
  account_id uuid not null,
  side text not null check (side in ('debit','credit')),
  amount_cents bigint not null check (amount_cents > 0),
  memo text not null default '',
  created_at timestamptz not null default now(),
  foreign key (transaction_id, store_id) references public.financial_ledger_transactions(id, store_id),
  foreign key (account_id, store_id) references public.financial_ledger_accounts(id, store_id)
);
create index if not exists financial_ledger_transactions_store_date_idx on public.financial_ledger_transactions(store_id, occurred_at desc);
create index if not exists financial_ledger_entries_transaction_idx on public.financial_ledger_entries(store_id, transaction_id);
create index if not exists financial_ledger_entries_account_idx on public.financial_ledger_entries(store_id, account_id, created_at desc);

create or replace function app.assert_financial_ledger_transaction_balanced() returns trigger
language plpgsql set search_path = public, app as $$
declare
  v_transaction_id uuid;
  v_debits numeric;
  v_credits numeric;
  v_count bigint;
begin
  if tg_table_name = 'financial_ledger_transactions' then
    v_transaction_id := new.id;
  else
    v_transaction_id := new.transaction_id;
  end if;
  select count(*), coalesce(sum(amount_cents) filter (where side = 'debit'), 0), coalesce(sum(amount_cents) filter (where side = 'credit'), 0)
    into v_count, v_debits, v_credits
    from public.financial_ledger_entries where transaction_id = v_transaction_id;
  if v_count < 2 or v_debits <> v_credits then
    raise exception 'financial ledger transaction % is not balanced', v_transaction_id using errcode = '23514';
  end if;
  return null;
end $$;

create constraint trigger financial_ledger_transaction_balance_check after insert on public.financial_ledger_transactions
  deferrable initially deferred for each row execute function app.assert_financial_ledger_transaction_balanced();
create constraint trigger financial_ledger_entry_balance_check after insert on public.financial_ledger_entries
  deferrable initially deferred for each row execute function app.assert_financial_ledger_transaction_balanced();

create or replace function app.reject_financial_ledger_mutation() returns trigger
language plpgsql set search_path = public, app as $$
begin
  raise exception 'financial ledger history is immutable; post a reversing entry instead' using errcode = '55000';
end $$;
create trigger financial_ledger_transactions_immutable before update or delete on public.financial_ledger_transactions
  for each row execute function app.reject_financial_ledger_mutation();
create trigger financial_ledger_entries_immutable before update or delete on public.financial_ledger_entries
  for each row execute function app.reject_financial_ledger_mutation();

create table if not exists public.payout_destinations (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  provider text not null,
  provider_destination_id text not null,
  country_code text not null check (country_code ~ '^[A-Z]{2}$'),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  masked_label text not null,
  verification_status text not null default 'pending' check (verification_status in ('pending','verified','restricted','rejected')),
  is_default boolean not null default false,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, provider, provider_destination_id),
  unique (id, store_id)
);
create unique index if not exists payout_destinations_one_default_idx on public.payout_destinations(store_id) where is_default;

create table if not exists public.payout_schedules (
  store_id uuid primary key references public.stores(id) on delete cascade,
  frequency text not null default 'manual' check (frequency in ('daily','every_3_days','every_5_days','weekly','monthly','manual')),
  weekday smallint check (weekday between 0 and 6),
  monthday smallint check (monthday between 1 and 31),
  timezone text not null default 'UTC',
  enabled boolean not null default false,
  next_run_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.payout_requests (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  idempotency_key text not null check (length(idempotency_key) between 1 and 200),
  destination_id uuid not null,
  amount_cents bigint not null check (amount_cents > 0),
  fee_cents bigint not null default 0 check (fee_cents >= 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  status text not null default 'scheduled' check (status in ('scheduled','processing','submitted','paid','failed','rejected','cancelled','on_hold')),
  provider text not null,
  provider_reference text,
  failure_reason text,
  requested_by uuid references auth.users(id) on delete set null,
  scheduled_at timestamptz,
  submitted_at timestamptz,
  expected_arrival_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, idempotency_key),
  foreign key (destination_id, store_id) references public.payout_destinations(id, store_id)
);
create index if not exists payout_requests_store_date_idx on public.payout_requests(store_id, created_at desc);
create index if not exists payout_requests_status_idx on public.payout_requests(status, scheduled_at) where status in ('scheduled','processing','submitted','on_hold');

create table if not exists public.payout_provider_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  provider_event_id text not null,
  store_id uuid references public.stores(id) on delete set null,
  payout_request_id uuid references public.payout_requests(id) on delete set null,
  payload_sha256 text not null check (payload_sha256 ~ '^[a-f0-9]{64}$'),
  event_type text not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  processing_error text,
  metadata jsonb not null default '{}'::jsonb,
  unique (provider, provider_event_id)
);

create table if not exists public.payout_reconciliation_records (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  payout_request_id uuid references public.payout_requests(id) on delete set null,
  provider text not null,
  provider_reference text,
  status text not null check (status in ('matched','missing_local','missing_provider','amount_mismatch','currency_mismatch','status_mismatch','needs_review')),
  local_amount_cents bigint,
  provider_amount_cents bigint,
  currency text check (currency is null or currency ~ '^[A-Z]{3}$'),
  details jsonb not null default '{}'::jsonb,
  checked_at timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['financial_ledger_accounts','financial_ledger_transactions','financial_ledger_entries','payout_destinations','payout_schedules','payout_requests','payout_reconciliation_records'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using (app.has_permission(store_id, %L))', t || '_read', t, 'settings:read');
  end loop;
  alter table public.payout_provider_events enable row level security;
end $$;

revoke all on public.financial_ledger_accounts, public.financial_ledger_transactions, public.financial_ledger_entries,
  public.payout_destinations, public.payout_schedules, public.payout_requests, public.payout_provider_events,
  public.payout_reconciliation_records from anon, authenticated;
grant select on public.financial_ledger_accounts, public.financial_ledger_transactions, public.financial_ledger_entries,
  public.payout_destinations, public.payout_schedules, public.payout_requests, public.payout_reconciliation_records to authenticated;

