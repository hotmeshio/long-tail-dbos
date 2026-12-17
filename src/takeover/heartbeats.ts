/**
 * The executors' heartbeats, kept in the system database. Every time is the
 * database's `now()`, so the nodes' clocks never matter.
 */

import type { Pool, PoolClient } from 'pg';

import { TAKEOVER_STORE } from '../constants';

const TABLE = `${TAKEOVER_STORE.SCHEMA}.${TAKEOVER_STORE.TABLE}`;

export interface Querier {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
}

/** Create the heartbeat table once, however many nodes start at the same moment. */
export async function ensureHeartbeats(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [TAKEOVER_STORE.SCHEMA_LOCK]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${TAKEOVER_STORE.SCHEMA}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      executor_id text PRIMARY KEY,
      instance text NOT NULL,
      app_version text NOT NULL,
      beat_at timestamptz NOT NULL DEFAULT now()
    )`);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export interface Beat {
  executorId: string;
  instance: string;
  appVersion: string;
  staleMs: number;
}

/**
 * Write this node's heartbeat. The row is taken only when it is this
 * instance's or has gone stale, in one statement; false means another live
 * process is beating under the same executor id.
 */
export async function beat(db: Querier, b: Beat): Promise<boolean> {
  const { rows } = await db.query(
    `INSERT INTO ${TABLE} AS h (executor_id, instance, app_version, beat_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (executor_id) DO UPDATE SET instance = EXCLUDED.instance, app_version = EXCLUDED.app_version, beat_at = now()
     WHERE h.instance = EXCLUDED.instance OR h.beat_at < now() - ($4 * interval '1 millisecond')
     RETURNING executor_id`,
    [b.executorId, b.instance, b.appVersion, b.staleMs],
  );
  return rows.length > 0;
}

/** When another instance last beat under `executorId`; undefined if no other instance holds the row. */
export async function rivalBeat(db: Querier, executorId: string, instance: string): Promise<string | undefined> {
  const { rows } = await db.query(`SELECT beat_at::text AS beat_at FROM ${TABLE} WHERE executor_id = $1 AND instance <> $2`, [executorId, instance]);
  return rows[0]?.beat_at;
}

/** Take the row from an instance that stopped beating at `beatAt`; false if it beat again since. */
export async function claimFrom(db: Querier, b: Beat, beatAt: string): Promise<boolean> {
  const { rows } = await db.query(
    `UPDATE ${TABLE} SET instance = $2, app_version = $3, beat_at = now()
     WHERE executor_id = $1 AND beat_at::text = $4 RETURNING executor_id`,
    [b.executorId, b.instance, b.appVersion, beatAt],
  );
  return rows.length > 0;
}

/** Executors that beat within the last `staleMs`. */
export async function liveExecutors(db: Querier, staleMs: number): Promise<Set<string>> {
  const { rows } = await db.query(`SELECT executor_id FROM ${TABLE} WHERE beat_at > now() - ($1 * interval '1 millisecond')`, [staleMs]);
  return new Set(rows.map((r) => r.executor_id as string));
}

/** A graceful stop removes this instance's row, so no one waits for it to go stale. */
export async function forget(db: Querier, executorId: string, instance: string): Promise<void> {
  await db.query(`DELETE FROM ${TABLE} WHERE executor_id = $1 AND instance = $2`, [executorId, instance]);
}

/** Run `fn` holding the sweep lock; undefined when another node holds it. */
export async function withSweepLock<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T | undefined> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS got', [TAKEOVER_STORE.SWEEP_LOCK]);
    if (!rows[0]?.got) return undefined;
    try {
      return await fn(client);
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [TAKEOVER_STORE.SWEEP_LOCK]);
    }
  } finally {
    client.release();
  }
}
