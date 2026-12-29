update public.themes set
  name = 'Haven',
  description = 'Warm editorial homeware with room-led discovery and thoughtful product storytelling.',
  design_style = 'Warm natural editorial',
  version = '1.0.0',
  preview_image = '/theme-assets/haven-preview.png',
  demo_path = '/theme-demos/haven',
  installation_defaults = '{"settings":{"palette":"warm-natural","cart":{"display":"drawer"}},"pages":{"home":{"sections":["announcement","header","hero","collection-list","rich-text","featured-products","image-text","footer"]}}}'::jsonb,
  updated_at = now()
where slug = 'haven';

insert into public.themes (
  slug, name, description, price_cents, design_style, version, status,
  published_at, preview_image, demo_path, installation_defaults
) values (
  'freshmarket', 'Freshmarket',
  'An expressive food storefront with bold product presentation and ingredient-led storytelling.',
  0, 'Expressive food editorial', '1.0.0', 'preview', now(),
  '/theme-assets/freshmarket-preview.png', '/theme-demos/freshmarket',
  '{"settings":{"palette":"market-day","cart":{"display":"drawer"}},"pages":{"home":{"sections":["announcement","header","hero","rich-text","collection-list","featured-products","image-text","footer"]}}}'::jsonb
) on conflict (slug) do update set
  name = excluded.name,
  description = excluded.description,
  design_style = excluded.design_style,
  version = excluded.version,
  status = 'preview',
  published_at = coalesce(public.themes.published_at, now()),
  preview_image = excluded.preview_image,
  demo_path = excluded.demo_path,
  installation_defaults = excluded.installation_defaults,
  updated_at = now();

insert into public.theme_category_assignments (theme_id, category_slug)
select id, 'home-furniture' from public.themes where slug = 'haven'
on conflict do nothing;

insert into public.theme_category_assignments (theme_id, category_slug)
select id, 'food-beverage' from public.themes where slug = 'freshmarket'
on conflict do nothing;

insert into public.theme_feature_assignments (theme_id, feature_slug)
select t.id, f.slug from public.themes t cross join public.theme_features f
where t.slug in ('haven', 'freshmarket')
  and f.slug in ('editable-storefront-sections', 'merchant-product-data', 'shared-cart-presentation')
on conflict do nothing;
