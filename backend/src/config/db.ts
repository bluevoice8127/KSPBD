import { Pool, PoolClient } from 'pg';
import { env } from './env';

export const pool = new Pool({
  connectionString: env.databaseUrl,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  console.error('[db] unexpected client error:', err.message);
});

/**
 * Run a function inside a transaction. Automatically commits on success
 * and rolls back on any thrown error.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Run all pending migrations. Files are executed in numeric order.
 * This is idempotent — all DDL uses IF NOT EXISTS.
 */
export async function runMigrations(): Promise<void> {
  const fs = await import('fs');
  const path = await import('path');
  const migDir = path.join(__dirname, '../../migrations');

  const files = fs.readdirSync(migDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migDir, file), 'utf-8');
    console.log(`[db] running migration: ${file}`);
    await pool.query(sql);
  }
  console.log('[db] migrations complete');
}
