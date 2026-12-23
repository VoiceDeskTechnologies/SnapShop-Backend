import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from './db/index.js';
import { sql } from 'kysely';

export type PlatformPermission = string;
export async function bootstrapPlatformAdmin(db: Db, user: { id: string; email: string | null }) {
  const configured = (process.env.SNAPSHOP_BOOTSTRAP_ADMIN_EMAILS ?? '').split(',').map((email) => email.trim().toLowerCase()).filter(Boolean);
  const email = user.email?.trim().toLowerCase();
  if (!email || !configured.includes(email)) return;
  const verified = await sql<{ id: string }>`select id from auth.users where id = ${user.id}::uuid and lower(email) = ${email} and email_confirmed_at is not null`.execute(db);
  if (!verified.rows[0]) return;
  const existing = await db.selectFrom('platform_admins').select(['id', 'role']).where('user_id', '=', user.id).executeTakeFirst();
  if (existing) return; // Never overwrite a manually assigned role.
  await db.insertInto('platform_admins').values({ user_id: user.id, email, role: 'SUPER_ADMIN', status: 'active', created_by: null }).onConflict((oc) => oc.column('user_id').doNothing()).execute();
  await db.insertInto('platform_admin_audit_logs').values({ actor_user_id: user.id, actor_email: email, action: 'bootstrap.super_admin', target_type: 'platform_admin', target_id: user.id, metadata: JSON.stringify({ source: 'SNAPSHOP_BOOTSTRAP_ADMIN_EMAILS' }) as unknown as Record<string, unknown>, ip_address: null }).execute();
}

export async function getPlatformAccess(db: Db, user: { id: string; email: string | null }) {
  await bootstrapPlatformAdmin(db, user);
  const admin = await db.selectFrom('platform_admins').select(['id', 'role', 'status']).where('user_id', '=', user.id).executeTakeFirst();
  if (!admin || admin.status !== 'active') return null;
  const rows = await db.selectFrom('platform_role_permissions').select('permission_key').where('role', '=', admin.role).execute();
  return { id: admin.id, role: admin.role, permissions: new Set(rows.map((r) => r.permission_key)) };
}

export function requirePlatformPermission(db: Db, permission: PlatformPermission) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: 'unauthenticated' });
    const access = await getPlatformAccess(db, req.user);
    if (!access) return reply.code(403).send({ error: 'forbidden' });
    if (!access.permissions.has(permission)) return reply.code(403).send({ error: 'forbidden', required: permission });
    req.platformAdmin = access;
  };
}

declare module 'fastify' {
  interface FastifyRequest { platformAdmin?: { id: string; role: string; permissions: Set<string> } }
}

export async function platformAudit(db: Db, req: FastifyRequest, action: string, targetType: string, targetId: string | null, metadata: Record<string, unknown> = {}) {
  await db.insertInto('platform_admin_audit_logs').values({
    actor_user_id: req.user?.id ?? null, actor_email: req.user?.email?.toLowerCase() ?? null,
    action, target_type: targetType, target_id: targetId,
    metadata: JSON.stringify(metadata) as unknown as Record<string, unknown>,
    ip_address: req.ip && req.ip.includes(':') ? null : req.ip ?? null,
  }).execute();
}
