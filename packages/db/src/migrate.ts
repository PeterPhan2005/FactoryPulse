import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { retentionDays } from '../../config/src/telemetry.js';

const directory = resolve('db/migrations');
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');

const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000 });
await client.connect();
try {
  await client.query('SELECT pg_advisory_lock(665430071)');
  const files = (await readdir(directory)).filter(name => /^\d{3}_[a-z_]+\.sql$/.test(name)).sort();

  if (!files.length) throw new Error('No migrations found');
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const applied = await client.query<{ name: string; checksum: string }>(
    'SELECT name, checksum FROM schema_migrations ORDER BY name'
  );

  for (const [index, migration] of applied.rows.entries()) {
    if (files[index] !== migration.name) throw new Error(`Migration sequence differs at ${migration.name}`);
  }

  for (const [index, file] of files.entries()) {
    const source = await readFile(resolve(directory, file), 'utf8');
    const checksum = createHash('sha256').update(source).digest('hex');
    const prior = applied.rows[index];
    if (prior) {
      if (prior.checksum !== checksum) throw new Error(`Applied migration changed: ${file}`);
      continue;
    }

    await client.query('BEGIN');
    try {
      await client.query(source);
      await client.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1, $2)', [file, checksum]);
      await client.query('COMMIT');
      console.log(JSON.stringify({ event: 'migration.applied', migration: file }));
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  const retention = retentionDays();
  await client.query(`
    SELECT alter_job(job_id, config => config || jsonb_build_object('drop_after', make_interval(days => $1::int)))
    FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_retention' AND hypertable_name = 'telemetry_readings'
      AND (config ->> 'drop_after')::interval IS DISTINCT FROM make_interval(days => $1::int)
  `, [retention]);
} finally {
  await client.end();
}
