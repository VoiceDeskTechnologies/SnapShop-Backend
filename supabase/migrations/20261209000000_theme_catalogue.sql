create table public.themes (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 120),
  name text not null check (length(name) between 1 and 120),
  description text not null default '' check (length(description) <= 2000),
  price_cents integer not null check (price_cents >= 0),
  currency text not null default 'USD' check (currency = 'USD'),
  design_style text check (design_style is null or length(design_style) between 1 and 100),
  developer text not null default 'SnapShop' check (length(developer) between 1 and 120),
  version text check (version is null or length(version) between 1 and 40),
  status text not null default 'planned' check (status in ('planned', 'published')),
  published_at timestamptz,
  updated_at timestamptz not null default now(),
  check (status <> 'published' or (published_at is not null and length(trim(description)) > 0))
);

create index themes_public_release_idx on public.themes (published_at desc, id) where status = 'published';
create index themes_public_price_idx on public.themes (price_cents, id) where status = 'published';

create table public.theme_categories (
  slug text primary key check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 120),
  name text not null unique check (length(name) between 1 and 120)
);
create table public.theme_category_assignments (
  theme_id uuid not null references public.themes(id) on delete cascade,
  category_slug text not null references public.theme_categories(slug) on delete cascade,
  primary key (theme_id, category_slug)
);
create index theme_category_assignments_category_idx on public.theme_category_assignments (category_slug, theme_id);

create table public.theme_features (
  slug text primary key check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 120),
  name text not null unique check (length(name) between 1 and 120)
);
create table public.theme_feature_assignments (
  theme_id uuid not null references public.themes(id) on delete cascade,
  feature_slug text not null references public.theme_features(slug) on delete cascade,
  primary key (theme_id, feature_slug)
);
create index theme_feature_assignments_feature_idx on public.theme_feature_assignments (feature_slug, theme_id);

alter table public.themes enable row level security;
alter table public.theme_categories enable row level security;
alter table public.theme_category_assignments enable row level security;
alter table public.theme_features enable row level security;
alter table public.theme_feature_assignments enable row level security;
create policy themes_public_read on public.themes for select to anon, authenticated using (status = 'published');
create policy theme_categories_public_read on public.theme_categories for select to anon, authenticated using (true);
create policy theme_features_public_read on public.theme_features for select to anon, authenticated using (true);
create policy theme_category_assignments_public_read on public.theme_category_assignments for select to anon, authenticated
  using (exists (select 1 from public.themes t where t.id = theme_id and t.status = 'published'));
create policy theme_feature_assignments_public_read on public.theme_feature_assignments for select to anon, authenticated
  using (exists (select 1 from public.themes t where t.id = theme_id and t.status = 'published'));
grant select on public.themes, public.theme_categories, public.theme_category_assignments,
  public.theme_features, public.theme_feature_assignments to anon, authenticated;

insert into public.theme_categories (slug, name) values
  ('fashion-apparel', 'Fashion and Apparel'),
  ('electronics-technology', 'Electronics and Technology'),
  ('beauty-cosmetics', 'Beauty and Cosmetics'),
  ('jewellery-accessories', 'Jewellery and Accessories'),
  ('home-furniture', 'Home and Furniture'),
  ('food-beverage', 'Food and Beverage'),
  ('health-wellness', 'Health and Wellness'),
  ('sports-fitness', 'Sports and Fitness'),
  ('digital-products', 'Digital Products'),
  ('art-photography', 'Art and Photography'),
  ('luxury-lifestyle', 'Luxury and Lifestyle'),
  ('general-store', 'General Store'),
  ('automotive', 'Automotive'),
  ('furniture-interior-design', 'Furniture and Interior Design'),
  ('kids-baby', 'Kids and Baby'),
  ('b2b-wholesale', 'B2B and Wholesale');

-- These are planning records, not available or installable themes.
insert into public.themes (slug, name, price_cents) values
  ('origin', 'Origin', 0), ('mode', 'Mode', 0), ('glow', 'Glow', 0),
  ('techline', 'Techline', 0), ('haven', 'Haven', 0), ('freshmart', 'Freshmart', 0),
  ('luxe', 'Luxe', 0), ('active', 'Active', 0), ('pixel', 'Pixel', 0),
  ('bloom', 'Bloom', 0), ('urban', 'Urban', 0), ('craft', 'Craft', 0),
  ('vogue', 'Vogue', 1500), ('monochrome', 'Monochrome', 1900),
  ('skinlab', 'Skinlab', 2700), ('sneakerhead', 'Sneakerhead', 3400),
  ('electron', 'Electron', 4200), ('casa', 'Casa', 4900),
  ('velocity', 'Velocity', 5900), ('aurelia', 'Aurelia', 6900),
  ('nexus', 'Nexus', 7900), ('noir', 'Noir', 8900),
  ('impact', 'Impact', 10900), ('atelier', 'Atelier', 12900),
  ('dynasty', 'Dynasty', 14900), ('hyperion', 'Hyperion', 17900),
  ('obsession', 'Obsession', 21900), ('infinity', 'Infinity', 25000);

insert into public.theme_category_assignments (theme_id, category_slug)
select t.id, a.category_slug from public.themes t
join (values
  ('origin', 'general-store'), ('mode', 'fashion-apparel'), ('glow', 'beauty-cosmetics'),
  ('techline', 'electronics-technology'), ('haven', 'home-furniture'), ('freshmart', 'food-beverage'),
  ('luxe', 'jewellery-accessories'), ('active', 'sports-fitness'), ('pixel', 'digital-products'),
  ('bloom', 'luxury-lifestyle'), ('urban', 'fashion-apparel'), ('craft', 'art-photography'),
  ('vogue', 'fashion-apparel'), ('monochrome', 'general-store'), ('skinlab', 'beauty-cosmetics'),
  ('sneakerhead', 'fashion-apparel'), ('electron', 'electronics-technology'), ('casa', 'home-furniture'),
  ('velocity', 'automotive'), ('aurelia', 'jewellery-accessories'), ('nexus', 'general-store'),
  ('noir', 'luxury-lifestyle'), ('impact', 'general-store'), ('atelier', 'luxury-lifestyle'),
  ('dynasty', 'fashion-apparel'), ('hyperion', 'electronics-technology'),
  ('obsession', 'luxury-lifestyle'), ('infinity', 'general-store')
) as a(theme_slug, category_slug) on t.slug = a.theme_slug;
