create table public.theme_reviews (
  id uuid primary key default gen_random_uuid(),
  theme_id uuid not null references public.themes(id) on delete cascade,
  store_id uuid not null references public.stores(id) on delete cascade,
  author_user_id uuid not null references auth.users(id) on delete cascade,
  rating smallint not null check (rating between 1 and 5),
  title text not null check (char_length(trim(title)) between 3 and 100),
  body text not null check (char_length(trim(body)) between 20 and 3000),
  status text not null default 'published' check (status in ('pending','published','hidden')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (theme_id, store_id)
);

create index theme_reviews_public_idx on public.theme_reviews(theme_id, created_at desc) where status='published';
alter table public.theme_reviews enable row level security;
revoke all on public.theme_reviews from anon, authenticated;
