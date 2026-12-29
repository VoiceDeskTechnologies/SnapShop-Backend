update public.themes set
  name = 'Techline',
  description = 'A premium storefront for technology products, electronics and accessories.',
  design_style = 'Consumer technology',
  version = '1.0.0',
  installation_defaults = '{"settings":{"cart":{"display":"drawer"}},"pages":{}}'::jsonb,
  updated_at = now()
where slug = 'techline';

insert into public.themes (
  slug, name, description, price_cents, design_style, version, status,
  published_at, preview_image, demo_path, installation_defaults
) values (
  'paperform', 'Paperform',
  'A refined digital storefront for downloadable documents, ebooks, templates and creative resources.',
  0, 'Digital editorial', '1.0.0', 'preview', now(),
  '/theme-assets/paperform-preview.png', '/theme-demos/paperform',
  '{"settings":{"cart":{"display":"drawer"}},"pages":{}}'::jsonb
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

update public.themes set
  status = 'preview',
  published_at = coalesce(published_at, now()),
  preview_image = '/theme-assets/techline-preview.png',
  demo_path = '/theme-demos/techline'
where slug = 'techline';

insert into public.theme_category_assignments (theme_id, category_slug)
select id, 'digital-products' from public.themes where slug = 'paperform'
on conflict do nothing;

insert into public.theme_features (slug, name) values
  ('editable-storefront-sections', 'Editable storefront sections'),
  ('merchant-product-data', 'Merchant product data'),
  ('shared-cart-presentation', 'Shared cart presentation settings')
on conflict do nothing;

insert into public.theme_feature_assignments (theme_id, feature_slug)
select t.id, f.slug from public.themes t cross join public.theme_features f
where t.slug in ('techline', 'paperform')
  and f.slug in ('editable-storefront-sections', 'merchant-product-data', 'shared-cart-presentation')
on conflict do nothing;
