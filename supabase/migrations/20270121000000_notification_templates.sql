create table public.store_notification_templates (
  store_id uuid not null references public.stores(id) on delete cascade,
  notification_key text not null check (notification_key ~ '^[a-z0-9_]{2,80}$'),
  subject text not null check (char_length(subject) between 1 and 180),
  preview_text text not null default '' check (char_length(preview_text) <= 240),
  content jsonb not null check (jsonb_typeof(content) = 'array' and jsonb_array_length(content) <= 30),
  enabled boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (store_id, notification_key)
);
create index store_notification_templates_updated_idx on public.store_notification_templates(store_id, updated_at desc);
alter table public.store_notification_templates enable row level security;
create policy store_notification_templates_read on public.store_notification_templates for select to authenticated
  using (app.has_permission(store_id, 'settings:read'));
create policy store_notification_templates_write on public.store_notification_templates for all to authenticated
  using (app.has_permission(store_id, 'settings:write'))
  with check (app.has_permission(store_id, 'settings:write'));
grant select, insert, update, delete on public.store_notification_templates to authenticated;
