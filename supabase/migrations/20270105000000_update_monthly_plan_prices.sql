update public.platform_subscription_plans
set monthly_price_cents = case slug
  when 'launch' then 2999
  when 'grow' then 7999
  when 'scale' then 14999
  else monthly_price_cents
end,
updated_at = now()
where slug in ('launch', 'grow', 'scale');
