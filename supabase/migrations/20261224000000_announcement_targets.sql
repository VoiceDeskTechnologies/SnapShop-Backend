alter table public.platform_announcements add column target_ids uuid[] not null default '{}';
alter table public.platform_announcements drop constraint platform_announcements_audience_check;
alter table public.platform_announcements add constraint platform_announcements_audience_check
  check (audience in ('all','selected_merchants','selected_plans'));
