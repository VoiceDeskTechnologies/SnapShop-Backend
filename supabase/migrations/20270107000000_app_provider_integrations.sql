create table public.store_app_integrations (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  app_id uuid not null references public.platform_apps(id) on delete cascade,
  provider text not null check (provider in ('resend','whatsapp_cloud','aftership')),
  status text not null default 'connected' check (status in ('connected','error')),
  encrypted_credentials text not null,
  public_settings jsonb not null default '{}'::jsonb check (jsonb_typeof(public_settings)='object'),
  last_verified_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id,app_id,provider)
);
create index store_app_integrations_store_idx on public.store_app_integrations(store_id,app_id);
alter table public.store_app_integrations enable row level security;

alter table public.store_app_records add column if not exists provider_message_id text;
alter table public.store_app_records add column if not exists delivered_at timestamptz;
