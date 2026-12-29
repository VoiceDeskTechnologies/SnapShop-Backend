update public.platform_plan_entitlements e
set monthly_ai_credits = case p.slug when 'launch' then 500 when 'grow' then 2500 when 'scale' then 10000 end,
    updated_at = now()
from public.platform_subscription_plans p
where p.id = e.plan_id and p.slug in ('launch', 'grow', 'scale');

update public.platform_subscription_plans
set features = case slug
  when 'launch' then '["One online store", "500 monthly SnapBot AI credits", "Product, inventory, customer and order workspace", "Storefront editor and free themes", "Core store analytics"]'::jsonb
  when 'grow' then '["Up to 3 stores", "Up to 5 staff accounts", "2,500 monthly SnapBot AI credits", "Marketing campaign drafts", "Expanded reports"]'::jsonb
  when 'scale' then '["Up to 10 stores", "Up to 15 staff accounts", "10,000 monthly SnapBot AI credits", "Advanced SnapBot access", "Expanded reporting tools"]'::jsonb
  else features end,
  updated_at = now()
where slug in ('launch', 'grow', 'scale');

insert into public.ai_operation_costs (operation, credits, enabled)
values ('chat_message', 1, true)
on conflict (operation) do update set credits = excluded.credits, enabled = excluded.enabled, updated_at = now();
