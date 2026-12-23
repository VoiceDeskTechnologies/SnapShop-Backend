import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';

export const publicAuthRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/auth/email-status', {
    config: { rateLimit: { max: 8, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { email } = z.object({ email: z.string().trim().email().max(254) }).parse(req.query);
    const result = await sql<{ exists: boolean }>`select exists(
      select 1 from auth.users where lower(email) = lower(${email})
    ) as exists`.execute(db);
    reply.header('cache-control', 'no-store, private');
    return { exists: result.rows[0]?.exists ?? false };
  });
};
