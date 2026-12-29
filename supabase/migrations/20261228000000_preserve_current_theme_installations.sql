-- Preserve current store themes as the catalog moves existing themes to paid tiers.
insert into public.store_theme_installations (store_id, theme_id, theme_version, draft_config)
select s.store_id, t.id, coalesce(t.version, '1.0.0'), coalesce(t.installation_defaults, '{}'::jsonb)
from public.storefronts s
cross join lateral (select coalesce(s.draft #>> '{design,theme}', s.published #>> '{design,theme}') as theme_slug) selected
join public.themes t on t.slug = selected.theme_slug and t.status = 'published'
on conflict (store_id, theme_id) do nothing;
