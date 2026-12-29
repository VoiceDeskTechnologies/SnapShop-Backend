create table public.platform_error_log_reads (
  admin_user_id uuid primary key references auth.users(id) on delete cascade,
  last_seen_at timestamptz not null,
  updated_at timestamptz not null default now()
);
alter table public.platform_error_log_reads enable row level security;
-- The cursor is accessed only through permission-checked platform API routes.
