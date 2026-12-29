create table public.store_contact_details (
  store_id uuid primary key references public.stores(id) on delete cascade,
  email text check (email is null or length(email) <= 254),
  phone text check (phone is null or length(phone) <= 40),
  address text check (address is null or length(address) <= 500),
  show_on_storefront boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.store_contact_details enable row level security;
create policy store_contact_details_read on public.store_contact_details for select to authenticated
  using (app.has_permission(store_id, 'settings:read'));
