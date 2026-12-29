-- Release a balanced set of twelve complete designs as free storefront themes.
update public.themes
set price_cents = 0,
    updated_at = now()
where slug in (
  'origin', 'mode', 'glow', 'freshmart', 'luxe', 'active',
  'pixel', 'bloom', 'urban', 'craft', 'hyperion', 'luxious'
);

