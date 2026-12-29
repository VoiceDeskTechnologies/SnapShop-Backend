insert into public.platform_subscription_plans
  (slug, name, monthly_price_cents, annual_price_cents, currency, active, features)
values
  ('launch', 'Launch', 3900, 34800, 'USD', true,
    '["Online storefront and themes", "Product and customer workspace", "Store policies and domain settings", "Core store analytics"]'::jsonb),
  ('grow', 'Grow', 10500, 94800, 'USD', true,
    '["Everything in Launch", "Team roles and permissions", "Multiple inventory locations", "Marketing campaign drafts"]'::jsonb),
  ('scale', 'Scale', 39900, 358800, 'USD', true,
    '["Everything in Grow", "Advanced team and location limits", "Expanded reporting tools", "International market tools"]'::jsonb)
on conflict (slug) do nothing;
