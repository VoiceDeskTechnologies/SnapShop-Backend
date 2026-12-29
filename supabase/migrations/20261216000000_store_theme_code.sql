create table public.store_theme_code (
  store_id uuid not null references public.stores(id) on delete cascade,
  path text not null check (path in ('layout/theme.liquid', 'templates/index.liquid', 'assets/theme.css')),
  draft_content text not null check (octet_length(draft_content) <= 100000),
  published_content text check (published_content is null or octet_length(published_content) <= 100000),
  updated_at timestamptz not null default now(),
  primary key (store_id, path)
);
alter table public.store_theme_code enable row level security;
create policy store_theme_code_read on public.store_theme_code for select to authenticated
  using (app.has_permission(store_id, 'themes:manage'));
create policy store_theme_code_write on public.store_theme_code for all to authenticated
  using (app.has_permission(store_id, 'themes:manage'))
  with check (app.has_permission(store_id, 'themes:manage'));
