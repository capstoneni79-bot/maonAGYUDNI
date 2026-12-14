import { strict as assert } from 'node:assert';
import { Pool } from 'pg';

process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/test';

const { pool, getConfiguredDatabaseUrl } = await import('./index');

// The exported pool is a stable handle that still looks like a pg Pool.
assert.ok(pool instanceof Pool, 'pool handle is recognised as a pg Pool');

// After the active pool is replaced (as updateDatabaseConnection does when an
// admin switches databases), the exported handle must use the new pool
// instead of the old, already-ended one.
assert.equal((globalThis as any)._postgresPool, undefined, 'importing does not open a pool');
assert.equal(pool.totalCount, 0);
const firstPool = (globalThis as any)._postgresPool;
assert.ok(firstPool, 'pool is created on first use');

const calls: string[] = [];
(globalThis as any)._postgresPool = {
  query: async (sql: string) => {
    calls.push(sql);
    return { rows: [{ ok: 1 }] };
  },
};
const result = await pool.query('SELECT 1');
assert.deepEqual(result.rows, [{ ok: 1 }]);
assert.deepEqual(calls, ['SELECT 1'], 'queries go to the replacement pool');

// POSTGRES_URL (set by the Vercel Supabase integration) is accepted.
delete process.env.DATABASE_URL;
process.env.POSTGRES_URL = 'postgresql://vercel:pw@example.test:5432/postgres';
assert.equal(getConfiguredDatabaseUrl(), 'postgresql://vercel:pw@example.test:5432/postgres');

await firstPool.end();
console.log('pool handle tests passed');
