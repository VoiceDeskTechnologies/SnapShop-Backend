import type { FastifyPluginAsync } from 'fastify';
import type { Db } from '../db/index.js';

export const meRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/me', async (req) => {
    const user = req.user!;
    const stores = await db
      .selectFrom('store_memberships as m')
      .innerJoin('stores as s', 's.id', 'm.store_id')
      .innerJoin('roles as r', 'r.id', 'm.role_id')
      .select(['s.id', 's.name', 's.slug', 's.currency', 's.country', 's.status', 'r.name as role'])
      .where('m.user_id', '=', user.id)
      .orderBy('s.created_at')
      .execute();
    return { user, stores };
  });
};
