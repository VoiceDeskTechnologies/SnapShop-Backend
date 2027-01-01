import { sql } from 'kysely';
import type { Db } from './db/index.js';

export function productReviewsInstallation(db: Db, storeId: string) {
  return db.selectFrom('store_app_installations as i')
    .innerJoin('platform_apps as a', 'a.id', 'i.app_id')
    .select('i.id').where('i.store_id', '=', storeId)
    .where('i.status', '=', 'installed').where('i.uninstalled_at', 'is', null)
    .where('a.slug', '=', 'snap-reviews').executeTakeFirst();
}

export async function publishedProductReviews(db: Db, storeId: string, productId: string) {
  const installation = await productReviewsInstallation(db, storeId);
  if (!installation) return null;

  type Review = { id: string; title: string; body: string; rating: number };
  const { rows } = await sql<{ average: number | null; count: number; items: Review[] }>`
    with reviews as (
      select id, title, data->>'review' as body, (data->>'rating')::int as rating, created_at
      from store_app_records
      where store_id = ${storeId}::uuid
        and installation_id = ${installation.id}::uuid
        and record_type = 'review' and status = 'published'
        and data->>'productId' = ${productId}
        and data->>'rating' in ('1', '2', '3', '4', '5')
        and coalesce(data->>'review', '') <> ''
    )
    select round(avg(rating), 1)::float as average, count(*)::int as count,
      coalesce((
        select jsonb_agg(jsonb_build_object('id', recent.id, 'title', recent.title, 'body', recent.body, 'rating', recent.rating)
          order by recent.created_at desc, recent.id)
        from (select * from reviews order by created_at desc, id limit 30) recent
      ), '[]'::jsonb) as items
    from reviews
  `.execute(db);
  return rows[0] ?? { average: null, count: 0, items: [] };
}
