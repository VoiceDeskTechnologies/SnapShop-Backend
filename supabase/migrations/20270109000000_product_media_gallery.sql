alter table public.product_images
  drop constraint if exists product_images_product_id_key;

alter table public.product_images
  add column position integer not null default 0 check (position between 0 and 6);

create unique index product_images_product_position_unique
  on public.product_images (product_id, position);
