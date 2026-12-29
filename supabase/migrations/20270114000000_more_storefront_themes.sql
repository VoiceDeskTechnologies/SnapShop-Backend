-- Add the nine user-supplied theme concepts to the shared storefront catalogue.
-- These entries use SnapShop's section renderer and merchant-owned catalog data.
insert into public.themes (
  slug, name, description, price_cents, design_style, version, status,
  published_at, demo_path, installation_defaults
) values
  ('kaira', 'Kaira', 'An editorial fashion storefront with flexible campaign sections and a live merchant product catalog.', 12900, 'Editorial fashion', '1.0.0', 'published', now(), '/theme-demos/kaira', '{"settings":{"theme":"kaira","cart":{"display":"drawer"}},"pages":{"home":{"template":"kaira"}}}'::jsonb),
  ('furni', 'Furni', 'A calm furniture and interiors storefront with room for product discovery and merchant storytelling.', 9900, 'Natural interior', '1.0.0', 'published', now(), '/theme-demos/furni', '{"settings":{"theme":"furni","cart":{"display":"drawer"}},"pages":{"home":{"template":"furni"}}}'::jsonb),
  ('gymlife', 'Gymlife', 'An energetic fitness storefront for training apparel, equipment and active-lifestyle products.', 0, 'Athletic editorial', '1.0.0', 'published', now(), '/theme-demos/gymlife', '{"settings":{"theme":"gymlife","cart":{"display":"drawer"}},"pages":{"home":{"template":"gymlife"}}}'::jsonb),
  ('tailstore', 'Tailstore', 'A clean fashion storefront with flexible campaign sections and straightforward product browsing.', 0, 'Modern casual', '1.0.0', 'published', now(), '/theme-demos/tailstore', '{"settings":{"theme":"tailstore","cart":{"display":"drawer"}},"pages":{"home":{"template":"tailstore"}}}'::jsonb),
  ('electro', 'Electro', 'A product-led electronics storefront with live catalog browsing and editable feature storytelling.', 14900, 'Modern technology', '1.0.0', 'published', now(), '/theme-demos/electro', '{"settings":{"theme":"electro","cart":{"display":"drawer"}},"pages":{"home":{"template":"electro"}}}'::jsonb),
  ('sarab', 'Sarab', 'A welcoming food storefront for specialty groceries, prepared foods and restaurant merchandise.', 0, 'Warm food editorial', '1.0.0', 'published', now(), '/theme-demos/sarab', '{"settings":{"theme":"sarab","cart":{"display":"drawer"}},"pages":{"home":{"template":"sarab"}}}'::jsonb),
  ('frozenyogurtshop', 'Frozen Yogurt Shop', 'A playful food storefront for frozen treats, seasonal flavors and related products.', 0, 'Playful food editorial', '1.0.0', 'published', now(), '/theme-demos/frozenyogurtshop', '{"settings":{"theme":"frozenyogurtshop","cart":{"display":"drawer"}},"pages":{"home":{"template":"frozenyogurtshop"}}}'::jsonb),
  ('logistica', 'Logistica', 'A service-led business layout with editable company messaging and optional catalog products.', 0, 'Business editorial', '1.0.0', 'published', now(), '/theme-demos/logistica', '{"settings":{"theme":"logistica","cart":{"display":"drawer"}},"pages":{"home":{"template":"logistica"}}}'::jsonb),
  ('stylish', 'Stylish', 'A footwear storefront with editorial campaign sections and live product and variant browsing.', 11900, 'Footwear editorial', '1.0.0', 'published', now(), '/theme-demos/stylish', '{"settings":{"theme":"stylish","cart":{"display":"drawer"}},"pages":{"home":{"template":"stylish"}}}'::jsonb)
on conflict (slug) do update set
  name = excluded.name,
  description = excluded.description,
  price_cents = excluded.price_cents,
  design_style = excluded.design_style,
  version = excluded.version,
  status = 'published',
  published_at = coalesce(public.themes.published_at, now()),
  demo_path = excluded.demo_path,
  installation_defaults = excluded.installation_defaults,
  updated_at = now();

insert into public.theme_category_assignments (theme_id, category_slug)
select t.id, a.category_slug
from public.themes t
join (values
  ('kaira', 'fashion-apparel'),
  ('furni', 'furniture-interior-design'),
  ('gymlife', 'sports-fitness'),
  ('tailstore', 'fashion-apparel'),
  ('electro', 'electronics-technology'),
  ('sarab', 'food-beverage'),
  ('frozenyogurtshop', 'food-beverage'),
  ('logistica', 'b2b-wholesale'),
  ('stylish', 'sports-fitness')
) as a(theme_slug, category_slug) on a.theme_slug = t.slug
on conflict do nothing;

insert into public.theme_feature_assignments (theme_id, feature_slug)
select t.id, f.slug from public.themes t
cross join public.theme_features f
where t.slug in ('kaira','furni','gymlife','tailstore','electro','sarab','frozenyogurtshop','logistica','stylish')
  and f.slug in ('live-product-catalog','theme-specific-layout','editable-storefront-sections','shared-cart-checkout','responsive-storefront')
on conflict do nothing;
