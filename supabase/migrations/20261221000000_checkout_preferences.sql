alter table public.store_configuration drop constraint if exists store_configuration_section_check;
alter table public.store_configuration add constraint store_configuration_section_check
  check (section in ('billing', 'payments', 'shipping', 'taxes', 'checkout', 'general', 'gift-cards', 'markets', 'brand', 'notifications', 'metafields', 'languages'));
