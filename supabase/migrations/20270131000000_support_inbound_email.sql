alter table public.platform_support_tickets
  add column inbound_token text not null default encode(gen_random_bytes(16),'hex');
create unique index platform_support_ticket_inbound_token_idx
  on public.platform_support_tickets(inbound_token);
