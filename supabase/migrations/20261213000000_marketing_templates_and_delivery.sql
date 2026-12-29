alter table public.marketing_campaigns
  add column template text not null default 'editorial' check (template in ('editorial', 'product_launch', 'special_offer')),
  add column status text not null default 'draft' check (status in ('draft', 'sent', 'failed')),
  add column sent_at timestamptz,
  add column sent_count integer not null default 0 check (sent_count >= 0);
