-- Register the built-in Pretty N' Pink theme so merchants can install it from
-- the theme catalogue and the visual editor's design picker.
insert into public.themes as current_theme (
  slug,
  name,
  description,
  price_cents,
  currency,
  design_style,
  developer,
  version,
  status,
  published_at,
  installation_defaults
)
values (
  'fashion-snapshop',
  'Pretty N'' Pink',
  'A modern fashion storefront for women''s and men''s collections, with three editable layouts and a complete shopping experience.',
  0,
  'USD',
  'Modern fashion',
  'SnapShop',
  '1.0.0',
  'published',
  now(),
  '{"settings":{},"pages":{}}'::jsonb
)
on conflict (slug) do update set
  name = excluded.name,
  description = excluded.description,
  price_cents = 0,
  currency = excluded.currency,
  design_style = excluded.design_style,
  developer = excluded.developer,
  version = coalesce(current_theme.version, excluded.version),
  status = 'published',
  published_at = coalesce(current_theme.published_at, now()),
  installation_defaults = coalesce(current_theme.installation_defaults, excluded.installation_defaults),
  updated_at = now();

insert into public.theme_category_assignments (theme_id, category_slug)
select id, 'fashion-apparel'
from public.themes
where slug = 'fashion-snapshop'
on conflict (theme_id, category_slug) do nothing;
