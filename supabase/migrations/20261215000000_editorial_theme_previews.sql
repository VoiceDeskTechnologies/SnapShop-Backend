update public.themes set
  status = 'preview',
  published_at = now(),
  updated_at = now(),
  preview_image = '/theme-assets/' || slug || '-preview.png',
  demo_path = '/theme-demos/' || slug,
  installation_defaults = case slug
    when 'luxious' then '{"settings":{},"pages":{"home":{"sections":["hero","product-grid","campaign","footer"]}}}'::jsonb
    else '{"settings":{},"pages":{"home":{"sections":["hero","product-grid","story","footer"]}}}'::jsonb
  end
where slug in ('luxious', 'atelier-beauty') and status = 'planned';

insert into public.theme_feature_assignments (theme_id, feature_slug)
select t.id, f.slug from public.themes t cross join public.theme_features f
where t.slug in ('luxious', 'atelier-beauty') and t.status = 'preview'
  and f.slug in ('demo-product-pages', 'demo-cart', 'responsive-demo', 'editorial-demo')
on conflict do nothing;
