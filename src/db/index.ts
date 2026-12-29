import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from './types.js';

export type Db = Kysely<Database>;

export function createDb(connectionString: string, timeouts?: Pick<pg.PoolConfig, 'connectionTimeoutMillis' | 'query_timeout'>): Db {
  const pool = new pg.Pool({ connectionString, max: 10, ...timeouts });
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}
