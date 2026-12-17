import { Pool, type PoolConfig } from 'pg';

import { SYSTEM_SESSION_OPTIONS } from './constants';

/**
 * A pool on the DBOS system database that outlives a database restart or
 * failover. The pool discards an idle connection that drops and opens another
 * on the next query; without a listener, its 'error' event would end the process.
 */
export function systemPool(config: PoolConfig): Pool {
  const pool = new Pool({ options: SYSTEM_SESSION_OPTIONS, ...config });
  pool.on('error', () => undefined);
  return pool;
}
