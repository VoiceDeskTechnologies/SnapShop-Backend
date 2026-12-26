import { PGlite } from '@electric-sql/pglite';
import {
  PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery, type DatabaseConnection, type Dialect, type Driver, type QueryResult,
} from 'kysely';

// PGlite uses a single connection, so Kysely transactions must hold it exclusively.
export function pgliteDialect(client: PGlite): Dialect {
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      const result = await client.query<R>(query.sql, [...query.parameters]);
      return { rows: result.rows, numAffectedRows: result.affectedRows === undefined ? undefined : BigInt(result.affectedRows) };
    },
    async *streamQuery(): AsyncIterableIterator<never> {
      throw new Error('Streaming is not supported by the test database');
    },
  };
  let tail = Promise.resolve();
  let unlock: (() => void) | undefined;
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      unlock = release;
      return connection;
    },
    async beginTransaction() { await client.exec('begin'); },
    async commitTransaction() { await client.exec('commit'); },
    async rollbackTransaction() { await client.exec('rollback'); },
    async releaseConnection() { unlock?.(); },
    async destroy() { await client.close(); },
  };
  return {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  };
}
