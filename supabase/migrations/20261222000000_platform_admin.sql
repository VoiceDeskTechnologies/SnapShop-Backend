-- Platform administration is separate from merchant roles and store permissions.
create table public.platform_admins (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  email text not null,
  role text not null check (role in ('SUPER_ADMIN', 'PLATFORM_ADMIN', 'SUPPORT_AGENT', 'FINANCE_ADMIN', 'THEME_MANAGER')),
  status text not null default 'active' check (status in ('active', 'suspended', 'revoked')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null
);
create table public.platform_permissions (
  permission_key text primary key,
  description text not null,
  created_at timestamptz not null default now()
);
create table public.platform_role_permissions (
  role text not null check (role in ('SUPER_ADMIN', 'PLATFORM_ADMIN', 'SUPPORT_AGENT', 'FINANCE_ADMIN', 'THEME_MANAGER')),
  permission_key text not null references public.platform_permissions(permission_key) on delete cascade,
  primary key (role, permission_key)
);
create table public.platform_admin_audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_user_id uuid references auth.users(id) on delete set null,
  actor_email text,
  action text not null,
  target_type text not null,
  target_id text,
  metadata jsonb not null default '{}'::jsonb,
  ip_address inet,
  created_at timestamptz not null default now()
);
create index platform_admin_audit_created_idx on public.platform_admin_audit_logs(created_at desc);
create index platform_admin_audit_actor_idx on public.platform_admin_audit_logs(actor_user_id, created_at desc);

insert into public.platform_permissions(permission_key, description) values
 ('platform.dashboard.view','View platform overview'),('platform.merchants.view','View merchants and their stores'),
 ('platform.merchants.manage','Manage merchant records'),('platform.merchants.suspend','Suspend or reactivate merchants'),
 ('platform.stores.view','View stores'),('platform.stores.manage','Manage stores'),
 ('platform.subscriptions.view','View subscription records'),('platform.subscriptions.manage','Manage subscriptions'),
 ('platform.transactions.view','View platform transactions'),('platform.themes.view','View platform themes'),
 ('platform.themes.manage','Manage platform themes'),('platform.apps.view','View app records'),
 ('platform.apps.manage','Manage app records'),('platform.domains.view','View platform domains'),
 ('platform.support.view','View support requests'),('platform.support.manage','Manage support requests'),
 ('platform.announcements.manage','Manage platform announcements'),('platform.settings.manage','Manage global settings'),
 ('platform.admins.manage','Manage platform administrators'),('platform.audit_logs.view','View platform audit logs')
on conflict do nothing;

insert into public.platform_role_permissions(role, permission_key)
select 'SUPER_ADMIN', permission_key from public.platform_permissions on conflict do nothing;
insert into public.platform_role_permissions(role, permission_key)
select 'PLATFORM_ADMIN', permission_key from public.platform_permissions
where permission_key not in ('platform.admins.manage','platform.audit_logs.view','platform.settings.manage') on conflict do nothing;
insert into public.platform_role_permissions(role, permission_key) values
 ('SUPPORT_AGENT','platform.dashboard.view'),('SUPPORT_AGENT','platform.merchants.view'),('SUPPORT_AGENT','platform.stores.view'),('SUPPORT_AGENT','platform.support.view'),('SUPPORT_AGENT','platform.support.manage'),
 ('FINANCE_ADMIN','platform.dashboard.view'),('FINANCE_ADMIN','platform.subscriptions.view'),('FINANCE_ADMIN','platform.transactions.view'),
 ('THEME_MANAGER','platform.dashboard.view'),('THEME_MANAGER','platform.themes.view'),('THEME_MANAGER','platform.themes.manage') on conflict do nothing;

alter table public.platform_admins enable row level security;
alter table public.platform_permissions enable row level security;
alter table public.platform_role_permissions enable row level security;
alter table public.platform_admin_audit_logs enable row level security;
-- No direct browser policies: access is through authenticated, permission checked API routes.
