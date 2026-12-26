import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import type { TokenVerifier } from '../src/auth.js';
import type { Db } from '../src/db/index.js';
import type { Database } from '../src/db/types.js';
import { pgliteDialect } from './pglite-dialect.js';

export const AUTH_STUB = `
  create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text, email_confirmed_at timestamptz default now(), raw_user_meta_data jsonb default '{}'::jsonb);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create role anon; create role authenticated; create role service_role;
  grant usage on schema auth to anon, authenticated;
`;

/** In-memory Postgres (PGlite) with the real migration applied. */
export async function createTestDb(verifyToken?: TokenVerifier, appCredentialsEncryptionKey?:string, observabilityIngestSecret?:string, rateLimitMax?: number) {
  const client = await PGlite.create({ extensions: { pgcrypto } });
  const db: Db = new Kysely<Database>({ dialect: pgliteDialect(client) });
  await client.exec(AUTH_STUB);
  const migrationDir = process.env.SNAPSHOP_TEST_MIGRATIONS || fileURLToPath(new URL('../supabase/migrations/', import.meta.url));
  const migrations = readdirSync(migrationDir).filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
  for (const name of migrations) {
    await client.exec(readFileSync(resolve(migrationDir, name), 'utf8'));
  }
  await client.exec(`
    grant usage on schema public to authenticated;
    grant select, insert, update, delete on all tables in schema public to authenticated;
  `);

  async function addUser(email: string): Promise<string> {
    const r = await client.query<{ id: string }>('insert into auth.users (email) values ($1) returning id', [email]);
    return r.rows[0]!.id;
  }

  /** Runs a query as an RLS-restricted Supabase "authenticated" user. */
  async function asUser<T>(userId: string, query: string): Promise<T[]> {
    await client.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${userId}', false);`);
    try {
      return (await client.query<T>(query)).rows;
    } finally {
      await client.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`);
    }
  }

  const app = await buildApp({
    rateLimitMax,
    db,
    appCredentialsEncryptionKey,
    observabilityIngestSecret,
    verifyToken: verifyToken ?? (async (token) => {
      if (!/^[0-9a-f-]{36}$/.test(token)) throw new Error('bad token');
      return { id: token, email: null };
    }),
  });

  return { db, client, app, addUser, asUser };
}
