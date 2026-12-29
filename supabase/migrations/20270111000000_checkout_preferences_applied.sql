alter table public.orders
  add column if not exists customer_note text,
  add column if not exists terms_accepted_at timestamptz;
