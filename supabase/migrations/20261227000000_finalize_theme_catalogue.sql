-- Release the complete bundled theme family. Origin is the single free starter;
-- every other complete design is a one-time theme purchase in the requested range.
update public.themes set
  price_cents = case slug
    when 'origin' then 0
    when 'mode' then 5900 when 'glow' then 6900 when 'techline' then 8900
    when 'haven' then 8900 when 'freshmart' then 5900 when 'luxe' then 7900
    when 'active' then 6900 when 'pixel' then 7900 when 'bloom' then 5900
    when 'urban' then 8900 when 'craft' then 6900 when 'vogue' then 12900
    when 'monochrome' then 9900 when 'skinlab' then 11900 when 'sneakerhead' then 11900
    when 'electron' then 14900 when 'casa' then 13900 when 'velocity' then 22900
    when 'aurelia' then 15900 when 'nexus' then 9900 when 'noir' then 16900
    when 'impact' then 10900 when 'atelier' then 12900 when 'dynasty' then 14900
    when 'hyperion' then 19900 when 'obsession' then 18900 when 'infinity' then 14900
    when 'luxious' then 17900 when 'atelier-beauty' then 12900
    when 'paperform' then 8900 when 'freshmarket' then 6900
    else price_cents end,
  status = 'published',
  published_at = coalesce(published_at, now()),
  version = coalesce(version, '1.0.0'),
  description = case when length(trim(description)) > 0 then description else
    'A complete, responsive storefront theme with an industry-focused layout, editable sections and SnapShop commerce.' end,
  installation_defaults = jsonb_build_object(
    'settings', jsonb_build_object('theme', slug, 'cart', jsonb_build_object('display', 'drawer')),
    'pages', jsonb_build_object('home', jsonb_build_object('template', slug))
  ),
  updated_at = now()
where slug in (
  'origin','mode','glow','techline','haven','freshmart','luxe','active','pixel','bloom','urban','craft',
  'vogue','monochrome','skinlab','sneakerhead','electron','casa','velocity','aurelia','nexus','noir',
  'impact','atelier','dynasty','hyperion','obsession','infinity','luxious','atelier-beauty','paperform','freshmarket'
);

insert into public.theme_features (slug, name) values
  ('live-product-catalog', 'Live merchant product catalog'),
  ('theme-specific-layout', 'Theme-specific storefront layout'),
  ('editable-storefront-sections', 'Editable storefront sections'),
  ('shared-cart-checkout', 'Shared cart and checkout'),
  ('responsive-storefront', 'Responsive desktop and mobile storefront')
on conflict (slug) do update set name = excluded.name;

insert into public.theme_feature_assignments (theme_id, feature_slug)
select t.id, f.slug from public.themes t
cross join public.theme_features f
where t.slug in (
  'origin','mode','glow','techline','haven','freshmart','luxe','active','pixel','bloom','urban','craft',
  'vogue','monochrome','skinlab','sneakerhead','electron','casa','velocity','aurelia','nexus','noir',
  'impact','atelier','dynasty','hyperion','obsession','infinity','luxious','atelier-beauty','paperform','freshmarket'
) and f.slug in ('live-product-catalog','theme-specific-layout','editable-storefront-sections','shared-cart-checkout','responsive-storefront')
on conflict do nothing;
