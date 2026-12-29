alter table public.platform_error_logs drop constraint platform_error_logs_source_check;
alter table public.platform_error_logs add constraint platform_error_logs_source_check check (source in ('platform','merchant','storefront','frontend'));
alter table public.platform_error_logs add column stack_trace text;
alter table public.platform_error_logs add column environment text;
