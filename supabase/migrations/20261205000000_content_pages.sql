create table public.content_pages (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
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

alter table public.content_pages enable row level security;
create policy content_pages_read on public.content_pages for select to authenticated
  using (app.has_permission(store_id, 'themes:manage'));
