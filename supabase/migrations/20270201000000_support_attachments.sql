create table public.platform_support_attachments (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.platform_support_tickets(id) on delete cascade,
  message_id uuid references public.platform_support_messages(id) on delete cascade,
  uploaded_by uuid not null references auth.users(id) on delete cascade,
  file_name text not null check (char_length(file_name) between 1 and 180),
  content_type text not null check (content_type in ('application/pdf','image/jpeg','image/png','image/webp','text/plain','text/csv')),
  size_bytes bigint not null check (size_bytes between 1 and 10485760),
  object_key text not null unique,
  status text not null default 'uploading' check (status in ('uploading','ready','failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index platform_support_attachments_ticket_idx on public.platform_support_attachments(ticket_id,created_at);
create index platform_support_attachments_message_idx on public.platform_support_attachments(message_id,created_at) where message_id is not null;
alter table public.platform_support_attachments enable row level security;
revoke all on public.platform_support_attachments from anon,authenticated;
