import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { requirePlatformPermission } from '../platform-admin.js';
import { requireStore } from '../tenant.js';

function ticketScope(storeId: string | undefined, userId: string) {
  return storeId ? sql`t.store_id = ${storeId}::uuid and t.created_by = ${userId}::uuid` : sql`true`;
}

export const supportLiveRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  async function watch(req: FastifyRequest, reply: FastifyReply, admin: boolean) {
    const { since, count } = z.object({ since: z.string().max(80).optional(), count: z.coerce.number().int().min(0).max(21).optional() }).parse(req.query);
    const userId = req.user!.id;
    const scope = ticketScope(req.tenant?.storeId, userId);
    const audience = admin ? 'admin' : 'merchant';
    const direction = admin ? 'inbound' : 'outbound';
    const readSnapshot = async () => {
      const result = await sql<{ revision: string; count: number }>`
        select (select coalesce(max(t.updated_at)::text, '') from platform_support_tickets t where ${scope}) as revision,
          (select count(*)::int from (
            select 1 from platform_support_messages m
              join platform_support_tickets t on t.id = m.ticket_id
              left join platform_support_reads r on r.ticket_id = t.id and r.user_id = ${userId}::uuid and r.audience = ${audience}
            where ${scope} and m.visibility = 'public' and m.direction = ${direction}
              and (r.read_at is null or (m.created_at, m.id) > (r.read_at, r.message_id))
            limit 21
          ) unread) as count
      `.execute(db);
      return result.rows[0]!;
    };
    const controller = new AbortController();
    const close = () => controller.abort();
    reply.raw.once('close', close);
    try {
      const deadline = Date.now() + 12000;
      let state = await readSnapshot();
      while (!controller.signal.aborted && state.revision === since && state.count === count && Date.now() < deadline) {
        await delay(2000, undefined, { signal: controller.signal });
        state = await readSnapshot();
      }
      return state;
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return reply.hijack();
    } finally {
      reply.raw.off('close', close);
    }
  }

  async function read(req: FastifyRequest, reply: FastifyReply, admin: boolean) {
    const { ticketId, messageId } = z.object({ ticketId: z.string().uuid(), messageId: z.string().uuid() }).parse(req.body);
    const userId = req.user!.id;
    const scope = ticketScope(req.tenant?.storeId, userId);
    const direction = admin ? 'inbound' : 'outbound';
    const audience = admin ? 'admin' : 'merchant';
    const result = await sql`
      insert into platform_support_reads (ticket_id, user_id, audience, read_at, message_id)
      select t.id, ${userId}::uuid, ${audience}, m.created_at, m.id
      from platform_support_tickets t join platform_support_messages m on m.ticket_id = t.id
      where ${scope} and t.id = ${ticketId}::uuid and m.id = ${messageId}::uuid and m.direction = ${direction} and m.visibility = 'public'
      on conflict (ticket_id, user_id, audience) do update set read_at = excluded.read_at, message_id = excluded.message_id
        where (platform_support_reads.read_at, platform_support_reads.message_id) < (excluded.read_at, excluded.message_id)
    `.execute(db);
    if (!result.numAffectedRows) {
      const existing = await sql`
        select 1 from platform_support_tickets t join platform_support_messages m on m.ticket_id = t.id
        where ${scope} and t.id = ${ticketId}::uuid and m.id = ${messageId}::uuid and m.direction = ${direction} and m.visibility = 'public'
      `.execute(db);
      if (!existing.rows.length) return reply.code(404).send({ error: 'not_found' });
    }
    return reply.code(204).send();
  }

  const adminAccess = requirePlatformPermission(db, 'platform.support.view');
  app.get('/platform/support/live', { preHandler: adminAccess }, (req, reply) => watch(req, reply, true));
  app.post('/platform/support/read', { preHandler: adminAccess }, (req, reply) => read(req, reply, true));
  app.get('/stores/:storeId/support/live', { preHandler: requireStore(db) }, (req, reply) => watch(req, reply, false));
  app.post('/stores/:storeId/support/read', { preHandler: requireStore(db) }, (req, reply) => read(req, reply, false));
};
