import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore } from '../tenant.js';

const categories = ['getting-started','storefront','products','orders','payments','themes','shipping','marketing','account','other'] as const;

export const forumRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/forum/topics', { preHandler: requireStore(db) }, async (req) => {
    const query = z.object({ q: z.string().trim().max(120).optional(), category: z.enum(categories).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    let base = db.selectFrom('merchant_forum_topics as t').innerJoin('stores as s','s.id','t.store_id').leftJoin('merchant_forum_replies as r','r.topic_id','t.id')
      .select(['t.id','t.title','t.body','t.category','t.status','t.created_at','t.updated_at','s.name as store_name',(eb) => eb.fn.count('r.id').distinct().as('reply_count')])
      .where('t.status','in',['open','solved','locked']);
    if (query.q) base = base.where((eb) => eb.or([eb('t.title','ilike',`%${query.q}%`),eb('t.body','ilike',`%${query.q}%`)]));
    if (query.category) base = base.where('t.category','=',query.category);
    const items = await base.groupBy(['t.id','s.id']).orderBy('t.status','asc').orderBy('t.updated_at','desc').limit(25).offset((query.page-1)*25).execute();
    return { items, page: query.page, hasMore: items.length === 25 };
  });

  app.post('/stores/:storeId/forum/topics', { preHandler: requireStore(db), config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = z.object({ title: z.string().trim().min(8).max(180), body: z.string().trim().min(20).max(12000), category: z.enum(categories) }).parse(req.body);
    const tenant = req.tenant!;
    const topic = await db.transaction().execute(async (trx) => {
      const created = await trx.insertInto('merchant_forum_topics').values({ store_id: tenant.storeId, author_user_id: tenant.userId, ...body }).returningAll().executeTakeFirstOrThrow();
      await audit(trx, tenant, 'forum.topic.created', 'forum_topic', created.id, { category: body.category });
      return created;
    });
    return reply.code(201).send({ topic });
  });

  app.get('/stores/:storeId/forum/topics/:topicId', { preHandler: requireStore(db) }, async (req, reply) => {
    const { topicId } = z.object({ topicId: z.string().uuid() }).parse(req.params);
    const topic = await db.selectFrom('merchant_forum_topics as t').innerJoin('stores as s','s.id','t.store_id')
      .select(['t.id','t.store_id','t.author_user_id','t.category','t.title','t.body','t.status','t.created_at','t.updated_at','s.name as store_name'])
      .where('t.id','=',topicId).where('t.status','in',['open','solved','locked']).executeTakeFirst();
    if (!topic) return reply.code(404).send({ error: 'not_found' });
    const replies = await db.selectFrom('merchant_forum_replies as r').innerJoin('stores as s','s.id','r.store_id')
      .select(['r.id','r.topic_id','r.author_user_id','r.body','r.created_at','s.name as store_name'])
      .where('r.topic_id','=',topicId).orderBy('r.created_at').execute();
    return { topic, replies, canReply: topic.status !== 'locked' };
  });

  app.post('/stores/:storeId/forum/topics/:topicId/replies', { preHandler: requireStore(db), config: { rateLimit: { max: 15, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { topicId } = z.object({ topicId: z.string().uuid() }).parse(req.params);
    const body = z.object({ body: z.string().trim().min(2).max(6000) }).parse(req.body);
    const tenant = req.tenant!;
    const topic = await db.selectFrom('merchant_forum_topics').select(['id','status']).where('id','=',topicId).where('status','in',['open','solved']).executeTakeFirst();
    if (!topic) return reply.code(404).send({ error: 'topic_unavailable' });
    const replyItem = await db.transaction().execute(async (trx) => {
      const created = await trx.insertInto('merchant_forum_replies').values({ topic_id: topicId, store_id: tenant.storeId, author_user_id: tenant.userId, body: body.body }).returningAll().executeTakeFirstOrThrow();
      await trx.updateTable('merchant_forum_topics').set({ updated_at: new Date() }).where('id','=',topicId).execute();
      await audit(trx, tenant, 'forum.reply.created', 'forum_topic', topicId);
      return created;
    });
    return reply.code(201).send({ reply: replyItem });
  });
};

export const publicForumRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/public/forum/topics', async (req) => {
    const query = z.object({ q: z.string().trim().max(120).optional(), category: z.enum(categories).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    let base = db.selectFrom('merchant_forum_topics as t').innerJoin('stores as s','s.id','t.store_id').leftJoin('merchant_forum_replies as r','r.topic_id','t.id')
      .select(['t.id','t.title','t.body','t.category','t.status','t.created_at','t.updated_at','s.name as store_name',(eb) => eb.fn.count('r.id').distinct().as('reply_count')])
      .where('t.status','in',['open','solved','locked']);
    if (query.q) base = base.where((eb) => eb.or([eb('t.title','ilike',`%${query.q}%`),eb('t.body','ilike',`%${query.q}%`)]));
    if (query.category) base = base.where('t.category','=',query.category);
    const items = await base.groupBy(['t.id','s.id']).orderBy('t.status','asc').orderBy('t.updated_at','desc').limit(25).offset((query.page-1)*25).execute();
    return { items, page: query.page, hasMore: items.length === 25 };
  });
};
