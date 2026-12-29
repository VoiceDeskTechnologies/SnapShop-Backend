alter table public.themes drop constraint themes_status_check;
alter table public.themes add constraint themes_status_check check (status in ('planned', 'preview', 'published'));
alter table public.themes add column preview_image text check (preview_image is null or preview_image ~ '^/theme-assets/[a-z0-9-]+[.]png$');
alter table public.themes add column demo_path text check (demo_path is null or demo_path ~ '^/theme-demos/[a-z0-9-]+$');
alter table public.themes add constraint themes_preview_ready_check
  check (status <> 'preview' or (published_at is not null and length(trim(description)) > 0 and preview_image is not null and demo_path is not null));

drop policy themes_public_read on public.themes;
create policy themes_public_read on public.themes for select to anon, authenticated using (status in ('preview', 'published'));
drop policy theme_category_assignments_public_read on public.theme_category_assignments;
create policy theme_category_assignments_public_read on public.theme_category_assignments for select to anon, authenticated
  using (exists (select 1 from public.themes t where t.id = theme_id and t.status in ('preview', 'published')));
drop policy theme_feature_assignments_public_read on public.theme_feature_assignments;
create policy theme_feature_assignments_public_read on public.theme_feature_assignments for select to anon, authenticated
  using (exists (select 1 from public.themes t where t.id = theme_id and t.status in ('preview', 'published')));

update public.themes set
  status = 'preview',
  description = 'A calm, minimalist demo storefront for thoughtful everyday goods. Explore sample products, collections and a demo cart.',
  design_style = 'Minimal',
  version = 'Demo 1',
  published_at = now(),
  updated_at = now(),
  preview_image = '/theme-assets/origin-preview.png',
  demo_path = '/theme-demos/origin'
where slug = 'origin' and status = 'planned' and description = '' and version is null;

insert into public.theme_features (slug, name) values
  ('demo-product-pages', 'Demo product pages'),
  ('demo-collections', 'Collection browsing'),
  ('demo-search', 'Demo product search'),
  ('demo-cart', 'Demo shopping cart'),
  ('responsive-demo', 'Responsive demo layout'),
  ('editorial-demo', 'Editorial story section')
on conflict do nothing;

insert into public.theme_feature_assignments (theme_id, feature_slug)
select t.id, f.slug from public.themes t cross join public.theme_features f
where t.slug = 'origin' and t.status = 'preview' and t.demo_path = '/theme-demos/origin'
  and f.slug in ('demo-product-pages', 'demo-collections', 'demo-search', 'demo-cart', 'responsive-demo', 'editorial-demo')
on conflict do nothing;
