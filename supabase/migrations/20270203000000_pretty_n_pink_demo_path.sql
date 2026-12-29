-- Backfill the existing demo link without overwriting a configured destination.
update public.themes
set demo_path = '/theme-demos/fashion-snapshop', updated_at = now()
where slug = 'fashion-snapshop' and demo_path is null;
