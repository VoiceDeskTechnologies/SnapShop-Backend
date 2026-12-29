create table public.platform_merchant_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  status text not null default 'active' check (status in ('active','suspended')),
  reason text check (reason is null or char_length(reason) <= 1000),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);
create table public.platform_announcements (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 160),
  message text not null check (char_length(message) between 1 and 5000),
  kind text not null default 'info' check (kind in ('info','success','warning','critical')),
  audience text not null default 'all' check (audience in ('all','merchants')),
  starts_at timestamptz not null default now(),
  expires_at timestamptz,
  active boolean not null default true,
  dismissible boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (expires_at is null or expires_at > starts_at)
);
create table public.platform_announcement_dismissals (
  announcement_id uuid not null references public.platform_announcements(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  dismissed_at timestamptz not null default now(),
  primary key (announcement_id, user_id)
);
create table public.platform_support_tickets (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  created_by uuid not null references auth.users(id) on delete cascade,
  assigned_admin_id uuid references public.platform_admins(user_id) on delete set null,
  subject text not null check (char_length(subject) between 1 and 180),
  priority text not null default 'normal' check (priority in ('low','normal','high','urgent')),
  status text not null default 'open' check (status in ('open','in_progress','waiting','resolved','closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index platform_support_ticket_status_idx on public.platform_support_tickets(status, updated_at desc);
create table public.platform_support_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.platform_support_tickets(id) on delete cascade,
  author_user_id uuid references auth.users(id) on delete set null,
  author_email text,
  visibility text not null default 'public' check (visibility in ('public','internal')),
  body text not null check (char_length(body) between 1 and 10000),
  created_at timestamptz not null default now()
);
create index platform_support_messages_ticket_idx on public.platform_support_messages(ticket_id, created_at);
create table public.platform_settings (
  setting_key text primary key check (setting_key ~ '^[a-z][a-z0-9_.-]{1,100}$'),
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);
create table public.platform_apps (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 120),
  description text not null default '' check (char_length(description) <= 3000),
  category text not null default 'General' check (char_length(category) between 1 and 80),
  developer text not null default 'SnapShop' check (char_length(developer) between 1 and 120),
  version text,
  status text not null default 'draft' check (status in ('draft','published','archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.platform_subscription_plans (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 1 and 100),
  monthly_price_cents integer not null default 0 check (monthly_price_cents >= 0),
  annual_price_cents integer not null default 0 check (annual_price_cents >= 0),
  currency char(3) not null default 'USD',
  active boolean not null default true,
  features jsonb not null default '[]'::jsonb check (jsonb_typeof(features) = 'array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.platform_subscriptions (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null unique references public.stores(id) on delete cascade,
  plan_id uuid not null references public.platform_subscription_plans(id),
  status text not null default 'trialing' check (status in ('trialing','active','past_due','canceled','paused')),
  billing_interval text not null default 'monthly' check (billing_interval in ('monthly','annual')),
  started_at timestamptz not null default now(),
  current_period_end timestamptz,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);
alter table public.platform_subscription_plans enable row level security;
alter table public.platform_subscriptions enable row level security;

alter table public.platform_merchant_accounts enable row level security;
alter table public.platform_announcements enable row level security;
alter table public.platform_announcement_dismissals enable row level security;
alter table public.platform_support_tickets enable row level security;
alter table public.platform_support_messages enable row level security;
alter table public.platform_settings enable row level security;
alter table public.platform_apps enable row level security;

insert into public.platform_role_permissions(role, permission_key) values
 ('PLATFORM_ADMIN','platform.settings.manage') on conflict do nothing;
