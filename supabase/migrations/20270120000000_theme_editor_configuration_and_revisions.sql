create table public.store_theme_editor_configs (
  store_id uuid not null references public.stores(id) on delete cascade,
  theme_id uuid not null references public.themes(id) on delete cascade,
  contract_version integer not null default 1 check (contract_version > 0),
  draft_config jsonb not null default '{}'::jsonb check (jsonb_typeof(draft_config) = 'object'),
  published_config jsonb check (published_config is null or jsonb_typeof(published_config) = 'object'),
  version bigint not null default 0 check (version >= 0),
  published_version bigint,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  published_at timestamptz,
  primary key (store_id, theme_id)
);
create index store_theme_editor_configs_store_updated_idx on public.store_theme_editor_configs(store_id, updated_at desc);
alter table public.store_theme_editor_configs enable row level security;
create policy store_theme_editor_configs_read on public.store_theme_editor_configs for select to authenticated
  using (app.has_permission(store_id, 'themes:manage'));
create policy store_theme_editor_configs_write on public.store_theme_editor_configs for all to authenticated
  using (app.has_permission(store_id, 'themes:manage'))
  with check (app.has_permission(store_id, 'themes:manage'));
grant select, insert, update, delete on public.store_theme_editor_configs to authenticated;

create table public.store_theme_editor_revisions (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  theme_id uuid not null references public.themes(id) on delete cascade,
  revision_number bigint not null check (revision_number > 0),
  config jsonb not null check (jsonb_typeof(config) = 'object'),
  revision_type text not null default 'draft' check (revision_type in ('draft','published','restored')),
  description text not null default '' check (char_length(description) <= 240),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (store_id, theme_id, revision_number),
  foreign key (store_id, theme_id) references public.store_theme_editor_configs(store_id, theme_id) on delete cascade
);
create index store_theme_editor_revisions_list_idx on public.store_theme_editor_revisions(store_id, theme_id, revision_number desc);
alter table public.store_theme_editor_revisions enable row level security;
create policy store_theme_editor_revisions_read on public.store_theme_editor_revisions for select to authenticated
  using (app.has_permission(store_id, 'themes:manage'));
create policy store_theme_editor_revisions_write on public.store_theme_editor_revisions for all to authenticated
  using (app.has_permission(store_id, 'themes:manage'))
  with check (app.has_permission(store_id, 'themes:manage'));
grant select, insert, update, delete on public.store_theme_editor_revisions to authenticated;
