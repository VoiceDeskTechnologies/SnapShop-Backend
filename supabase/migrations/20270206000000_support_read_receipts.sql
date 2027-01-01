create table public.platform_support_reads (
  ticket_id uuid not null references public.platform_support_tickets(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  audience text not null check (audience in ('merchant', 'admin')),
  read_at timestamptz not null,
  message_id uuid not null,
  primary key (ticket_id, user_id, audience)
);

alter table public.platform_support_reads enable row level security;

create index platform_support_ticket_merchant_activity_idx
  on public.platform_support_tickets (store_id, created_by, updated_at desc);
create index platform_support_ticket_activity_idx on public.platform_support_tickets (updated_at desc);
create index platform_support_message_inbox_idx
  on public.platform_support_messages (direction, ticket_id, created_at, id)
  where visibility = 'public';
