create table public.platform_error_logs (
  id uuid primary key default gen_random_uuid(),
  request_id text,
  severity text not null check (severity in ('warning','error')),
  source text not null check (source in ('platform','merchant','storefront')),
  store_id uuid references public.stores(id) on delete set null,
  store_name text,
  store_slug text,
  merchant_email text,
  method text not null,
  route text not null,
  status_code integer check (status_code is null or status_code between 100 and 599),
  error_code text,
  message text not null,
  suggested_fix text not null,
  created_at timestamptz not null default now()
);
create index platform_error_logs_created_idx on public.platform_error_logs(created_at desc);
create index platform_error_logs_store_created_idx on public.platform_error_logs(store_id, created_at desc);
create index platform_error_logs_severity_created_idx on public.platform_error_logs(severity, created_at desc);
alter table public.platform_error_logs enable row level security;
-- No browser policies. Logs are readable only through the permission-checked platform API.
insert into public.platform_permissions(permission_key, description)
values ('platform.errors.view','View platform and merchant error and warning logs') on conflict do nothing;
insert into public.platform_role_permissions(role, permission_key)
values ('SUPER_ADMIN','platform.errors.view'), ('PLATFORM_ADMIN','platform.errors.view') on conflict do nothing;
