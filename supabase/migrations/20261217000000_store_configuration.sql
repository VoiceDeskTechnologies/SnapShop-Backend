create table public.store_configuration (
  store_id uuid not null references public.stores(id) on delete cascade,
  section text not null check (section in ('billing', 'payments', 'shipping', 'taxes', 'gift-cards', 'markets', 'brand', 'notifications', 'metafields', 'languages')),
  settings jsonb not null default '{}'::jsonb check (jsonb_typeof(settings) = 'object'),
  updated_at timestamptz not null default now(),
  primary key (store_id, section)
);
alter table public.store_configuration enable row level security;
create policy store_configuration_read on public.store_configuration for select to authenticated
  using (app.has_permission(store_id, 'settings:read'));
create policy store_configuration_write on public.store_configuration for all to authenticated
  using (app.has_permission(store_id, 'settings:write'))
  with check (app.has_permission(store_id, 'settings:write'));
