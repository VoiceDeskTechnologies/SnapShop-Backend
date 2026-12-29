update public.themes as t set
  status = 'preview',
  description = v.description,
  design_style = v.design_style,
  version = 'Demo 1',
  published_at = now(),
  updated_at = now(),
  preview_image = '/theme-assets/' || t.slug || '-preview.png',
  demo_path = '/theme-demos/' || t.slug
from (values
  ('mode', 'Editorial fashion', 'A fashion demo with an editorial lookbook and sample wardrobe.'),
  ('glow', 'Soft beauty', 'A beauty demo with a gentle palette and sample skincare collection.'),
  ('techline', 'Modern technology', 'A technology demo with sample audio products and comparison.'),
  ('haven', 'Lifestyle interior', 'A home demo with a relaxed interior and collection browsing.'),
  ('freshmart', 'Fresh market', 'A grocery demo with sample fresh and pantry collections.'),
  ('luxe', 'Minimal jewellery', 'A jewellery demo with a refined editorial presentation.'),
  ('active', 'Bold fitness', 'A fitness demo featuring sample training and footwear collections.'),
  ('pixel', 'Creative digital', 'A digital-products demo with sample creative resources.'),
  ('bloom', 'Soft floral', 'A floral demo with sample bouquets and gift collections.'),
  ('urban', 'Streetwear editorial', 'A streetwear demo with an editorial sample lookbook.'),
  ('craft', 'Artisan editorial', 'A craft demo featuring sample handmade objects.'),
  ('vogue', 'Fashion editorial', 'A fashion demo with an immersive sample lookbook.'),
  ('monochrome', 'Monochrome minimal', 'A minimalist lifestyle demo in a monochrome palette.'),
  ('skinlab', 'Refined beauty', 'A skincare demo with sample products and a botanical story.'),
  ('sneakerhead', 'Sneaker editorial', 'A footwear demo with sample product options and a lookbook.'),
  ('electron', 'Technical product', 'An electronics demo with sample products and comparison.'),
  ('casa', 'Interior editorial', 'A furniture demo with sample living and object collections.'),
  ('velocity', 'Motorsport', 'An automotive demo with sample products and comparison.'),
  ('aurelia', 'Luxury jewellery', 'A jewellery demo with an editorial sample collection.'),
  ('nexus', 'Contemporary lifestyle', 'A lifestyle demo with sample collections for the home.'),
  ('noir', 'Dark luxury', 'A dark editorial demo with a sample luxury collection.'),
  ('impact', 'Bold commerce', 'A bold product demo with a sample featured collection.'),
  ('atelier', 'Creative editorial', 'A design demo featuring a sample craft-inspired collection.'),
  ('dynasty', 'Premium fashion', 'A fashion demo with a sample editorial lookbook.'),
  ('hyperion', 'Immersive technology', 'A technology demo with sample audio and comparison.'),
  ('obsession', 'Luxury editorial', 'A luxury demo with an editorial sample lookbook.'),
  ('infinity', 'Multipurpose editorial', 'A lifestyle demo with sample interiors and featured products.')
) as v(slug, design_style, description)
where t.slug = v.slug and t.status = 'planned' and t.description = '' and t.version is null;

insert into public.theme_features (slug, name) values
  ('demo-options', 'Sample product options'),
  ('demo-comparison', 'Sample product comparison'),
  ('demo-quick-add', 'Demo quick add'),
  ('demo-layouts', 'Alternate demo layout'),
  ('demo-gallery', 'Sample collection gallery'),
  ('demo-related', 'Sample related products')
on conflict do nothing;

insert into public.theme_feature_assignments (theme_id, feature_slug)
select t.id, f.slug from public.themes t cross join public.theme_features f
where t.status = 'preview' and t.demo_path = '/theme-demos/' || t.slug
  and t.slug in (
    'mode', 'glow', 'techline', 'haven', 'freshmart', 'luxe', 'active', 'pixel', 'bloom',
    'urban', 'craft', 'vogue', 'monochrome', 'skinlab', 'sneakerhead', 'electron', 'casa',
    'velocity', 'aurelia', 'nexus', 'noir', 'impact', 'atelier', 'dynasty', 'hyperion', 'obsession', 'infinity'
  )
  and f.slug in ('demo-product-pages', 'demo-collections', 'demo-search', 'demo-cart', 'responsive-demo', 'editorial-demo', 'demo-options')
on conflict do nothing;

insert into public.theme_feature_assignments (theme_id, feature_slug)
select t.id, 'demo-comparison' from public.themes t
where t.status = 'preview' and t.demo_path = '/theme-demos/' || t.slug
  and t.slug in ('techline', 'vogue', 'monochrome', 'skinlab', 'sneakerhead', 'electron', 'casa', 'velocity',
    'aurelia', 'nexus', 'noir', 'impact', 'atelier', 'dynasty', 'hyperion', 'obsession', 'infinity')
on conflict do nothing;

insert into public.theme_feature_assignments (theme_id, feature_slug)
select t.id, f.slug from public.themes t cross join public.theme_features f
where t.status = 'preview' and t.demo_path = '/theme-demos/' || t.slug
  and t.slug in ('vogue', 'monochrome', 'skinlab', 'sneakerhead', 'electron', 'casa', 'velocity', 'aurelia',
    'nexus', 'noir', 'impact', 'atelier', 'dynasty', 'hyperion', 'obsession', 'infinity')
  and f.slug in ('demo-quick-add', 'demo-layouts', 'demo-gallery', 'demo-related')
on conflict do nothing;
