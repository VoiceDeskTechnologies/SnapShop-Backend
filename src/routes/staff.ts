import { createHash, randomBytes } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { audit, requireStore } from '../tenant.js';

const uuid = z.string().uuid();
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const roleBody = z.object({
  name: z.string().trim().min(1).max(80),
  permissions: z.array(z.string().max(80)).min(1).max(50),
});

export const staffRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  app.get('/stores/:storeId/staff', { preHandler: requireStore(db, 'staff:read') }, async (req) => {
    const storeId = req.tenant!.storeId;
    const roles = await sql<{ id: string; name: string; permissions: string[] }>`
      select r.id, r.name, coalesce(array_agg(rp.permission_key) filter (where rp.permission_key is not null), '{}') as permissions
      from roles r left join role_permissions rp on rp.role_id = r.id
      where r.store_id = ${storeId}::uuid or r.store_id is null
      group by r.id order by r.name`.execute(db);
    const members = await sql<{ id: string; email: string; role: string }>`
      select m.id, p.email, r.name as role from store_memberships m
      join profiles p on p.id = m.user_id join roles r on r.id = m.role_id
      where m.store_id = ${storeId}::uuid order by p.email`.execute(db);
    const invitations = await sql<{ id: string; email: string; expires_at: Date; accepted_at: Date | null; revoked_at: Date | null }>`
      select id, email, expires_at, accepted_at, revoked_at from staff_invitations
      where store_id = ${storeId}::uuid order by created_at desc limit 100`.execute(db);
    return { roles: roles.rows, members: members.rows, invitations: invitations.rows };
  });

  app.post('/stores/:storeId/roles', { preHandler: requireStore(db, 'staff:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = roleBody.parse(req.body);
    const permissions = [...new Set(body.permissions)];
    if (permissions.some((p) => !tenant.permissions.has(p))) return reply.code(403).send({ error: 'cannot_grant_permission' });
    const role = await db.transaction().execute(async (trx) => {
      const result = await sql<{ id: string }>`insert into roles (store_id, name) values (${tenant.storeId}::uuid, ${body.name}) returning id`.execute(trx);
      const id = result.rows[0]!.id;
      for (const permission of permissions) {
        await sql`insert into role_permissions (role_id, permission_key) values (${id}::uuid, ${permission})`.execute(trx);
      }
      await audit(trx, tenant, 'role.created', 'role', id, { permissions });
      return id;
    });
    return reply.code(201).send({ id: role });
  });

  app.post('/stores/:storeId/invitations', { preHandler: requireStore(db, 'staff:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const body = z.object({ email: z.string().trim().email().max(254), roleId: uuid }).parse(req.body);
    const role = await sql<{ name: string; permissions: string[] }>`
      select r.name, coalesce(array_agg(rp.permission_key) filter (where rp.permission_key is not null), '{}') as permissions
      from roles r left join role_permissions rp on rp.role_id = r.id
      where r.id = ${body.roleId}::uuid and (r.store_id = ${tenant.storeId}::uuid or r.store_id is null)
      group by r.id`.execute(db);
    const selected = role.rows[0];
    if (!selected || selected.name === 'Owner') return reply.code(400).send({ error: 'invalid_role' });
    if (selected.permissions.some((p) => !tenant.permissions.has(p))) return reply.code(403).send({ error: 'cannot_grant_permission' });
    const token = randomBytes(32).toString('base64url');
    const result = await db.transaction().execute(async (trx) => {
      const created = await sql<{ id: string }>`
        insert into staff_invitations (store_id, email, role_id, token_hash, invited_by, expires_at)
        values (${tenant.storeId}::uuid, ${body.email.toLowerCase()}, ${body.roleId}::uuid, ${hash(token)}, ${tenant.userId}::uuid, now() + interval '7 days')
        returning id`.execute(trx);
      await audit(trx, tenant, 'staff.invited', 'invitation', created.rows[0]!.id, { email: body.email.toLowerCase() });
      return created.rows[0]!;
    });
    return reply.code(201).send({ id: result.id, token });
  });

  app.post('/stores/:storeId/invitations/:invitationId/revoke', { preHandler: requireStore(db, 'staff:write') }, async (req, reply) => {
    const tenant = req.tenant!;
    const { invitationId } = z.object({ invitationId: uuid }).parse(req.params);
    const revoked = await db.transaction().execute(async (trx) => {
      const result = await sql<{ id: string }>`
        update staff_invitations set revoked_at = now()
        where id = ${invitationId}::uuid and store_id = ${tenant.storeId}::uuid
          and accepted_at is null and revoked_at is null returning id`.execute(trx);
      if (!result.rows[0]) return false;
      await audit(trx, tenant, 'staff.invitation_revoked', 'invitation', invitationId);
      return true;
    });
    if (!revoked) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });

  app.post('/invitations/accept', async (req, reply) => {
    const { token } = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).parse(req.body);
    const userId = req.user!.id;
    const accepted = await db.transaction().execute(async (trx) => {
      const matches = await sql<{ id: string; store_id: string; role_id: string }>`
        select i.id, i.store_id, i.role_id from staff_invitations i
        join auth.users u on u.id = ${userId}::uuid and lower(u.email) = i.email and u.email_confirmed_at is not null
        where i.token_hash = ${hash(token)} and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
        for update of i`.execute(trx);
      const invitation = matches.rows[0];
      if (!invitation) return null;
      const added = await sql<{ id: string }>`
        insert into store_memberships (store_id, user_id, role_id)
        values (${invitation.store_id}::uuid, ${userId}::uuid, ${invitation.role_id}::uuid)
        on conflict (store_id, user_id) do nothing returning id`.execute(trx);
      if (!added.rows[0]) return null;
      await sql`update staff_invitations set accepted_at = now() where id = ${invitation.id}::uuid`.execute(trx);
      await audit(trx, { storeId: invitation.store_id, userId, permissions: new Set() }, 'staff.joined', 'membership', added.rows[0].id);
      return invitation.store_id;
    });
    if (!accepted) return reply.code(400).send({ error: 'invitation_invalid_or_already_member' });
    return { storeId: accepted };
  });
};
