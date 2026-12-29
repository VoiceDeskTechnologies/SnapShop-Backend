alter table public.platform_apps
  add column if not exists short_description text not null default '',
  add column if not exists icon_key text not null default 'grid',
  add column if not exists pricing_type text not null default 'free' check (pricing_type in ('free','paid')),
  add column if not exists monthly_price_cents integer not null default 0 check (monthly_price_cents >= 0),
  add column if not exists is_first_party boolean not null default false,
  add column if not exists featured boolean not null default false,
  add column if not exists permissions jsonb not null default '[]'::jsonb,
  add column if not exists requirements jsonb not null default '{}'::jsonb,
  add column if not exists features jsonb not null default '[]'::jsonb,
  add column if not exists screenshots jsonb not null default '[]'::jsonb,
  add column if not exists changelog jsonb not null default '[]'::jsonb;

alter table public.product_images
  add column if not exists original_image_data bytea,
  add column if not exists original_size_bytes integer not null default 0,
  add column if not exists optimized_size_bytes integer not null default 0,
  add column if not exists optimized_at timestamptz;
update public.product_images set optimized_size_bytes=octet_length(image_data) where optimized_size_bytes=0;

create table public.store_app_installations (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  app_id uuid not null references public.platform_apps(id) on delete restrict,
  status text not null default 'installed' check (status in ('installed','needs_configuration','paused','failed')),
  version text,
  settings jsonb not null default '{}'::jsonb check (jsonb_typeof(settings) = 'object'),
  installed_by uuid not null references auth.users(id) on delete restrict,
  installed_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  uninstalled_at timestamptz,
  unique (store_id, app_id)
);
create index store_app_installations_store_status_idx on public.store_app_installations(store_id,status) where uninstalled_at is null;
create index store_app_installations_app_idx on public.store_app_installations(app_id) where uninstalled_at is null;
alter table public.store_app_installations enable row level security;
create policy store_app_installations_read on public.store_app_installations for select to authenticated
  using (app.has_permission(store_id,'apps:manage'));

create table public.store_app_reviews (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  app_id uuid not null references public.platform_apps(id) on delete cascade,
  author_user_id uuid not null references auth.users(id) on delete cascade,
  rating smallint not null check (rating between 1 and 5),
  title text not null check (char_length(title) between 1 and 120),
  body text not null check (char_length(body) between 1 and 3000),
  status text not null default 'pending' check (status in ('pending','published','rejected')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id,app_id,author_user_id)
);
create index store_app_reviews_app_status_idx on public.store_app_reviews(app_id,status,created_at desc);
alter table public.store_app_reviews enable row level security;
create policy store_app_reviews_read on public.store_app_reviews for select to authenticated
  using (app.has_permission(store_id,'apps:manage'));

create table public.store_app_records (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  installation_id uuid not null references public.store_app_installations(id) on delete cascade,
  record_type text not null check (char_length(record_type) between 1 and 60),
  title text not null check (char_length(title) between 1 and 180),
  status text not null default 'active' check (char_length(status) between 1 and 60),
  data jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index store_app_records_installation_created_idx on public.store_app_records(installation_id,created_at desc);
create index store_app_records_store_type_idx on public.store_app_records(store_id,record_type,status);
alter table public.store_app_records enable row level security;
create policy store_app_records_read on public.store_app_records for select to authenticated
  using (app.has_permission(store_id,'apps:manage'));

create table public.store_app_events (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  app_id uuid not null references public.platform_apps(id) on delete cascade,
  event_type text not null check (char_length(event_type) between 1 and 100),
  event_key text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (app_id,event_key)
);
create index store_app_events_store_app_created_idx on public.store_app_events(store_id,app_id,created_at desc);
alter table public.store_app_events enable row level security;
create policy store_app_events_read on public.store_app_events for select to authenticated
  using (app.has_permission(store_id,'apps:manage'));

create table public.platform_app_categories (
  slug text primary key check (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  name text not null unique,
  description text not null default '',
  icon_key text not null default 'grid',
  sort_order smallint not null default 0
);
alter table public.platform_app_categories enable row level security;
create policy platform_app_categories_public_read on public.platform_app_categories for select to anon, authenticated using (true);
insert into public.platform_app_categories(slug,name,description,icon_key,sort_order) values
 ('marketing','Marketing','Campaigns and customer communication.','megaphone',1),
 ('sales-conversion','Sales & Conversion','Tools that help shoppers complete a purchase.','trending-up',2),
 ('customer-experience','Customer Experience','Reviews, wishlists and buyer confidence.','heart',3),
 ('store-management','Store Management','Inventory and daily store operations.','package',4),
 ('orders-fulfillment','Orders & Fulfillment','Fulfillment and delivery management.','truck',5),
 ('analytics','Analytics','Store performance and business reporting.','chart',6),
 ('seo-performance','SEO & Performance','Search visibility and storefront quality.','search',7),
 ('loyalty-retention','Loyalty & Retention','Retention, rewards and repeat sales.','gift',8),
 ('payments-finance','Payments & Finance','Payment and financial workflows.','wallet',9),
 ('productivity','Productivity','Automations that save time.','sparkles',10),
 ('digital-products','Digital Products','Products delivered online.','box',11),
 ('bookings-services','Bookings & Services','Appointments and service businesses.','calendar',12)
on conflict (slug) do update set name=excluded.name,description=excluded.description,icon_key=excluded.icon_key,sort_order=excluded.sort_order;

insert into public.platform_apps
  (slug,name,description,short_description,category,developer,version,status,icon_key,pricing_type,monthly_price_cents,is_first_party,featured,permissions,requirements,features)
values
  ('snap-reviews','Snap Reviews','Collect product reviews, moderate submissions, display verified ratings and manage review requests.','Collect reviews, star ratings and customer photos.','Customer Experience','SnapShop','1.0.0','published','star','free',0,true,true,'["products:read","customers:read","orders:read"]'::jsonb,'{}'::jsonb,'["Product reviews and star ratings","Review moderation queue","Verified purchase indicators","Review request workflow"]'::jsonb),
  ('wishlist','Wishlist','Let customers save products for later and help your team understand product interest.','Save products for later and understand demand.','Sales & Conversion','SnapShop','1.0.0','published','heart','free',0,true,true,'["products:read","customers:read"]'::jsonb,'{}'::jsonb,'["Saved product lists","Customer activity","Popular saved products","Conversion reporting"]'::jsonb),
  ('product-bundles','Product Bundles','Create product bundles with selected products and a bundle price.','Create product bundles and track their performance.','Sales & Conversion','SnapShop','1.0.0','published','package','free',0,true,true,'["products:read","products:write"]'::jsonb,'{}'::jsonb,'["Bundle builder","Product selection","Discounted bundle pricing","Sales performance"]'::jsonb),
  ('upsell-cross-sell','Upsell & Cross-Sell','Create product recommendations and post-purchase offers with measurable attribution.','Recommend relevant products and offers.','Sales & Conversion','SnapShop','1.0.0','published','trending-up','free',0,true,true,'["products:read","orders:read"]'::jsonb,'{}'::jsonb,'["Offer builder","Placement management","Attributed orders","Revenue reporting"]'::jsonb),
  ('back-in-stock','Back in Stock Alerts','Capture customer requests for unavailable products and manage restock notifications.','Collect restock requests and manage alerts.','Customer Experience','SnapShop','1.0.0','published','bell','free',0,true,false,'["products:read","customers:read"]'::jsonb,'{}'::jsonb,'["Subscriber list","Inventory trigger rules","Notification history","Product demand"]'::jsonb),
  ('snap-email-marketing','Snap Email Marketing','Build campaign drafts, manage audiences and prepare email automation workflows.','Campaign drafts, segments and automation workflows.','Marketing','SnapShop','1.0.0','published','mail','free',0,true,true,'["customers:read","marketing:write"]'::jsonb,'{"integration":"resend"}'::jsonb,'["Campaign builder","Audience segments","Automation workflows","Delivery reporting when connected"]'::jsonb),
  ('whatsapp-notifications','WhatsApp Notifications','Configure opt-in WhatsApp notification preferences and review message activity.','Manage WhatsApp notification preferences.','Marketing','SnapShop','1.0.0','published','message-circle','free',0,true,false,'["orders:read","customers:read"]'::jsonb,'{"integration":"whatsapp_business"}'::jsonb,'["Opt-in configuration","Template library","Message activity","Provider connection status"]'::jsonb),
  ('snap-order-tracking','Snap Order Tracking','Manage shipment records, carrier references and customer tracking activity.','Shipment records and customer tracking updates.','Orders & Fulfillment','SnapShop','1.0.0','published','truck','free',0,true,true,'["orders:read","orders:write"]'::jsonb,'{}'::jsonb,'["Shipment list","Carrier and tracking details","Tracking events","Customer-facing status"]'::jsonb),
  ('loyalty-rewards','Loyalty & Rewards','Configure points, rewards and VIP tiers and manage customer balances.','Reward customers and manage loyalty points.','Loyalty & Retention','SnapShop','1.0.0','published','gift','free',0,true,false,'["customers:read","orders:read"]'::jsonb,'{}'::jsonb,'["Points configuration","Reward catalog","VIP tiers","Customer balances"]'::jsonb),
  ('snap-seo','Snap SEO Manager','Audit product metadata, update search titles and descriptions and manage redirects.','Improve metadata and manage storefront redirects.','SEO & Performance','SnapShop','1.0.0','published','search','free',0,true,false,'["products:read","products:write","settings:read"]'::jsonb,'{}'::jsonb,'["Metadata audit","Title and description editor","Redirect manager","Search appearance checks"]'::jsonb),
  ('snap-image-optimizer','Snap Image Optimizer','Review product images and prepare optimized image variants for your catalog.','Optimize product imagery and track savings.','SEO & Performance','SnapShop','1.0.0','published','image','free',0,true,false,'["products:read","products:write"]'::jsonb,'{}'::jsonb,'["Processing queue","Optimization results","Storage savings","Error visibility"]'::jsonb),
  ('returns-exchanges','Returns & Exchanges','Review return requests, record approval decisions and manage exchange workflows.','Review returns and manage exchange decisions.','Orders & Fulfillment','SnapShop','1.0.0','published','rotate-ccw','free',0,true,false,'["orders:read","orders:write","customers:read"]'::jsonb,'{}'::jsonb,'["Return request queue","Eligibility settings","Approval workflow","Exchange tracking"]'::jsonb)
on conflict (slug) do update set
  name=excluded.name,description=excluded.description,short_description=excluded.short_description,
  category=excluded.category,developer=excluded.developer,version=excluded.version,status='published',
  icon_key=excluded.icon_key,pricing_type=excluded.pricing_type,monthly_price_cents=excluded.monthly_price_cents,
  is_first_party=true,featured=excluded.featured,permissions=excluded.permissions,
  requirements=excluded.requirements,features=excluded.features,updated_at=now();
