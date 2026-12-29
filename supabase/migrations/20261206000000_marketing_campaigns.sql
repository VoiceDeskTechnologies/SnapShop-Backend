create table public.marketing_campaigns (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  name text not null check (length(name) between 1 and 120),
  subject text not null check (length(subject) between 1 and 200),
  body text not null default '' check (length(body) <= 20000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index marketing_campaigns_store_idx on public.marketing_campaigns (store_id, created_at desc);
alter table public.marketing_campaigns enable row level security;
create policy marketing_campaigns_read on public.marketing_campaigns for select to authenticated
  using (app.has_permission(store_id, 'marketing:write'));
