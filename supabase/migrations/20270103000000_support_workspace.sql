create sequence if not exists public.platform_support_ticket_number_seq;

alter table public.platform_support_tickets
  add column ticket_number bigint,
  add column category text not null default 'other',
  add column channel text not null default 'help_center',
  add column first_response_at timestamptz,
  add column resolved_at timestamptz,
  add column closed_at timestamptz,
  add column snoozed_until timestamptz,
  add column last_customer_message_at timestamptz,
  add column client_request_id uuid,
  drop constraint platform_support_tickets_status_check;

update public.platform_support_tickets
set ticket_number = nextval('public.platform_support_ticket_number_seq'),
    status = case when status = 'waiting' then 'waiting_for_customer' else status end;

alter table public.platform_support_tickets
  alter column ticket_number set not null,
  alter column ticket_number set default nextval('public.platform_support_ticket_number_seq'),
  alter column status set default 'new',
  add constraint platform_support_tickets_status_check
    check (status in ('new','open','in_progress','pending','waiting_for_customer','resolved','closed','snoozed')),
  add constraint platform_support_tickets_requester_client_request_unique
    unique (store_id, created_by, client_request_id);

create unique index platform_support_ticket_number_unique on public.platform_support_tickets(ticket_number);
create index platform_support_ticket_queue_idx on public.platform_support_tickets(status, priority, updated_at desc);
create index platform_support_ticket_assignee_idx on public.platform_support_tickets(assigned_admin_id, status, updated_at desc);

alter table public.platform_support_messages
  add column channel text not null default 'help_center',
  add column direction text not null default 'inbound',
  add column delivery_status text not null default 'received',
  add column provider_message_id text;

create unique index platform_support_message_provider_id_unique
  on public.platform_support_messages(provider_message_id)
  where provider_message_id is not null;
