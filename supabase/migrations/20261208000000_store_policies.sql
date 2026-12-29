create table public.store_policies (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  kind text not null check (kind in ('refund', 'privacy', 'terms', 'shipping', 'contact', 'custom')),
  handle text not null check (handle ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(handle) <= 120),
  title text not null check (length(title) between 1 and 120),
  body text not null default '' check (length(body) <= 20000),
  published_title text,
  published_body text,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, handle),
  check ((published_at is null and published_title is null and published_body is null)
    or (published_at is not null and published_title is not null and published_body is not null))
);

create unique index store_policies_standard_kind_idx on public.store_policies (store_id, kind)
  where kind <> 'custom';

alter table public.store_policies enable row level security;
create policy store_policies_read on public.store_policies for select to authenticated
  using (app.has_permission(store_id, 'settings:read'));
