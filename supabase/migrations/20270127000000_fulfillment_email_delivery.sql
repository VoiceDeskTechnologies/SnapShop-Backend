alter table public.order_fulfillments
  add column notification_status text not null default 'pending'
    check (notification_status in ('pending', 'sent', 'failed', 'skipped')),
  add column notification_message_id text,
  add column notification_error text,
  add column notification_sent_at timestamptz,
  add column notification_attempted_at timestamptz;
