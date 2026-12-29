-- A manifest is supplied by the platform only after a theme's runtime is ready.
alter table public.themes add column installation_defaults jsonb
  check (installation_defaults is null or jsonb_typeof(installation_defaults) = 'object');

insert into public.themes (slug, name, description, price_cents, design_style, version)
values
  ('luxious', 'Luxious', 'An editorial fashion theme adapted from the supplied Velocity starter.', 18000, 'Editorial fashion', '1.0.0'),
  ('atelier-beauty', 'Atelier Beauty', 'A quiet-luxury beauty and skincare theme.', 11000, 'Quiet luxury beauty', '1.0.0');

insert into public.theme_category_assignments (theme_id, category_slug)
select id, case slug when 'luxious' then 'fashion-apparel' else 'beauty-cosmetics' end
from public.themes where slug in ('luxious', 'atelier-beauty');

create table public.store_theme_installations (
  store_id uuid not null references public.stores(id) on delete cascade,
  theme_id uuid not null references public.themes(id),
  theme_version text not null,
  draft_config jsonb not null check (jsonb_typeof(draft_config) = 'object'),
  installed_at timestamptz not null default now(),
  primary key (store_id, theme_id)
);

alter table public.store_theme_installations enable row level security;
create policy store_theme_installations_read on public.store_theme_installations
  for select to authenticated using (app.has_permission(store_id, 'themes:manage'));
grant select on public.store_theme_installations to authenticated;
