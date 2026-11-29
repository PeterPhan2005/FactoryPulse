import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';

export function connect(connectionString: string) {
  return new Kysely<Record<never, never>>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        connectionString,
        max: 8,
        connectionTimeoutMillis: 3000,
        statement_timeout: 5000,
        query_timeout: 7000,
        idle_in_transaction_session_timeout: 10000,
        options: '-c timezone=UTC',
      }),
    }),
  });
}

export type Database = ReturnType<typeof connect>;
export { sql };

export async function checkDatabase(db: Database) {
  await sql`SELECT 1 FROM factories LIMIT 1`.execute(db);
}
