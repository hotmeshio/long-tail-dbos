import { describe, it, expect, vi } from 'vitest';

import { beat, claimFrom, ensureHeartbeats, forget, liveExecutors, rivalBeat, withSweepLock } from '../../../src/takeover/heartbeats';

const B = { executorId: 'site-1-node-1', instance: 'i-1', appVersion: 'v1', staleMs: 60_000 };

function querier(rows: unknown[] = []) {
  return { query: vi.fn(async () => ({ rows })) };
}

function pool(client: { query: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }) {
  return { connect: vi.fn(async () => client) } as any;
}

describe('heartbeats', () => {
  it('creates the table under a transaction lock, so nodes starting together create it once', async () => {
    const client = { query: vi.fn(async () => ({ rows: [] })), release: vi.fn() };
    await ensureHeartbeats(pool(client));
    const sql = client.query.mock.calls.map((c: any[]) => c[0] as string);
    expect(sql[0]).toBe('BEGIN');
    expect(sql[1]).toContain('pg_advisory_xact_lock');
    expect(sql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS long_tail_dbos.executor_heartbeats'))).toBe(true);
    expect(sql.at(-1)).toBe('COMMIT');
    expect(client.release).toHaveBeenCalled();
  });

  it('beats with the database clock, taking the row only when it is this instance\'s or stale', async () => {
    const db = querier([{ executor_id: B.executorId }]);
    expect(await beat(db, B)).toBe(true);
    const [sql, values] = db.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('now()');
    expect(sql).toContain('WHERE h.instance = EXCLUDED.instance OR h.beat_at <');
    expect(values).toEqual(['site-1-node-1', 'i-1', 'v1', 60_000]);
  });

  it('reports a refused beat: another live process holds the executor id', async () => {
    expect(await beat(querier([]), B)).toBe(false);
  });

  it('reads a rival\'s last beat and takes the row only if that beat has not moved', async () => {
    expect(await rivalBeat(querier([{ beat_at: '2026-12-16 10:00:00+00' }]), B.executorId, B.instance)).toBe('2026-12-16 10:00:00+00');
    expect(await rivalBeat(querier([]), B.executorId, B.instance)).toBeUndefined();
    const db = querier([]);
    expect(await claimFrom(db, B, '2026-12-16 10:00:00+00')).toBe(false);
    expect((db.query.mock.calls[0] as unknown as [string, unknown[]])[1]).toContain('2026-12-16 10:00:00+00');
  });

  it('lists the executors that beat within the stale window', async () => {
    const live = await liveExecutors(querier([{ executor_id: 'a' }, { executor_id: 'b' }]), 60_000);
    expect([...live]).toEqual(['a', 'b']);
  });

  it('forgets only this instance\'s row', async () => {
    const db = querier();
    await forget(db, B.executorId, B.instance);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('DELETE'), ['site-1-node-1', 'i-1']);
  });

  it('runs the sweep only when it takes the lock, and always gives the lock back', async () => {
    const free = { query: vi.fn(async (sql: string) => ({ rows: sql.includes('try') ? [{ got: true }] : [] })), release: vi.fn() };
    const fn = vi.fn(async () => 'swept');
    expect(await withSweepLock(pool(free), fn)).toBe('swept');
    expect(free.query.mock.calls.at(-1)![0]).toContain('pg_advisory_unlock');

    const held = { query: vi.fn(async () => ({ rows: [{ got: false }] })), release: vi.fn() };
    const skipped = vi.fn();
    expect(await withSweepLock(pool(held), skipped)).toBeUndefined();
    expect(skipped).not.toHaveBeenCalled();
    expect(held.release).toHaveBeenCalled();
  });
});
