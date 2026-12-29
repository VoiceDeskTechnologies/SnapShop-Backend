-- Preserve the Pretty N' Pink launch theme while keeping retired previews available
-- to their existing records without exposing them in the public catalogue.
update public.themes
set status='planned', published_at=null, updated_at=now()
where slug<>'fashion-snapshop' and status in ('preview','published');
