-- Preserve payment and fulfillment relationships when merchants delete orders.
alter table public.orders add column deleted_at timestamptz;

create index orders_active_store_placed_idx
  on public.orders (store_id, placed_at desc)
  where deleted_at is null;
