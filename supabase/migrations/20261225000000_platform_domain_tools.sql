alter table public.store_domains add column verification_attempted_at timestamptz;
alter table public.store_domains add column verification_error text;

insert into public.platform_permissions(permission_key,description)
values ('platform.domains.manage','Retry and manage DNS domain verification') on conflict do nothing;
insert into public.platform_role_permissions(role,permission_key) values
 ('SUPER_ADMIN','platform.domains.manage'),('PLATFORM_ADMIN','platform.domains.manage') on conflict do nothing;
