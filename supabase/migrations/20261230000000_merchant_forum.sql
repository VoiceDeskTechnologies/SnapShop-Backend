create table public.merchant_forum_topics (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  author_user_id uuid not null references auth.users(id) on delete cascade,
  category text not null check (category in ('getting-started','storefront','products','orders','payments','themes','shipping','marketing','account','other')),
  title text not null check (length(title) between 8 and 180),
  body text not null check (length(body) between 20 and 12000),
  status text not null default 'open' check (status in ('open','solved','locked','hidden')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index merchant_forum_topics_recent_idx on public.merchant_forum_topics(status, updated_at desc);
create index merchant_forum_topics_category_idx on public.merchant_forum_topics(category, updated_at desc);

create table public.merchant_forum_replies (
  id uuid primary key default gen_random_uuid(),
  topic_id uuid not null references public.merchant_forum_topics(id) on delete cascade,
  store_id uuid not null references public.stores(id) on delete cascade,
  author_user_id uuid not null references auth.users(id) on delete cascade,
  body text not null check (length(body) between 2 and 6000),
  created_at timestamptz not null default now()
);
create index merchant_forum_replies_topic_idx on public.merchant_forum_replies(topic_id, created_at);

alter table public.merchant_forum_topics enable row level security;
alter table public.merchant_forum_replies enable row level security;
