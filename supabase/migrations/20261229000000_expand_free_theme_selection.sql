-- Broaden the free lineup while retaining the selected niche starter themes.
update public.themes set price_cents = 0, updated_at = now()
where slug in ('mode', 'glow', 'luxe', 'luxious', 'hyperion');
