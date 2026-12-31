alter table public.themes alter column developer set default 'KwikPages';
alter table public.platform_apps alter column developer set default 'KwikPages';

update public.themes
set developer = 'KwikPages',
    name = replace(replace(name, 'SnapShop', 'KwikPages'), 'Snap Payments', 'KwikPay'),
    description = replace(replace(description, 'SnapShop', 'KwikPages'), 'Snap Payments', 'KwikPay')
where developer = 'SnapShop';

update public.platform_apps
set developer = 'KwikPages',
    name = replace(replace(name, 'SnapShop', 'KwikPages'), 'Snap Payments', 'KwikPay'),
    description = replace(replace(description, 'SnapShop', 'KwikPages'), 'Snap Payments', 'KwikPay'),
    short_description = replace(replace(short_description, 'SnapShop', 'KwikPages'), 'Snap Payments', 'KwikPay')
where is_first_party and developer = 'SnapShop';
