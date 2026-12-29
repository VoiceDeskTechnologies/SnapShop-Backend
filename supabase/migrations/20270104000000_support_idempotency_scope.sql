alter table public.platform_support_tickets
  drop constraint if exists platform_support_tickets_requester_client_request_unique,
  add constraint platform_support_tickets_requester_client_request_unique
    unique (store_id, created_by, client_request_id);
