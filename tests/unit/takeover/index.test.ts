import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const store = vi.hoisted(() => ({
  ensureHeartbeats: vi.fn(),
  beat: vi.fn(),
  rivalBeat: vi.fn(),
  claimFrom: vi.fn(),
  forget: vi.fn(),
  withSweepLock: vi.fn(),
  sweep: vi.fn(),
  lostPass: vi.fn(),
  end: vi.fn(),
}));
const pg = vi.hoisted(() => ({ Pool: vi.fn() }));
vi.mock('pg', () => pg);
vi.mock('../../../src/takeover/heartbeats', () => store);
vi.mock('../../../src/takeover/sweep', () => ({ sweep: store.sweep }));
vi.mock('../../../src/takeover/lost-runs', () => ({ watchLostRuns: vi.fn(() => ({ pass: store.lostPass })), runningInThisProcess: vi.fn(() => () => true) }));

import { startExecutorTakeover, type TakeoverEvent } from '../../../src/takeover';

const OPTS = { systemDatabaseUrl: 'postgres://x/sys', executorId: 'site-1-node-1', applicationVersion: 'v1', heartbeatMs: 10, staleMs: 50 };
const dbos = (launched = true) => ({ isInitialized: () => launched, listWorkflows: vi.fn(), resumeWorkflows: vi.fn() });

describe('startExecutorTakeover', () => {
  const events: TakeoverEvent[] = [];
  const onEvent = (e: TakeoverEvent) => events.push(e);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    events.length = 0;
    store.beat.mockResolvedValue(true);
    store.forget.mockResolvedValue(undefined);
    store.ensureHeartbeats.mockResolvedValue(undefined);
    store.end.mockResolvedValue(undefined);
    pg.Pool.mockImplementation(() => ({ end: store.end, on: vi.fn() }));
    store.withSweepLock.mockImplementation(async (_pool: unknown, fn: (c: unknown) => unknown) => fn({}));
    store.sweep.mockResolvedValue(undefined);
    store.lostPass.mockResolvedValue(0);
  });
  afterEach(() => vi.useRealTimers());

  it('refuses settings where a node would look dead between two beats', async () => {
    await expect(startExecutorTakeover({ ...OPTS, staleMs: 30 })).rejects.toThrow('staleMs must be longer than three heartbeats');
    await expect(startExecutorTakeover({ ...OPTS, executorId: '' })).rejects.toThrow('executorId is required');
  });

  it('asks the server to end a silent session in seconds, so a node that dies mid-sweep frees the sweep lock', async () => {
    const takeover = await startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos() });
    expect(pg.Pool).toHaveBeenCalledWith(expect.objectContaining({ connectionString: 'postgres://x/sys', options: '-c tcp_keepalives_idle=5 -c tcp_keepalives_interval=2 -c tcp_keepalives_count=3' }));
    await takeover.stop();
  });

  it('takes over nothing until this node has beaten without a break for the stale window', async () => {
    const takeover = await startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos() });
    await vi.advanceTimersByTimeAsync(40);
    expect(store.sweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(40);
    expect(store.sweep).toHaveBeenCalled();
    await takeover.stop();
  });

  it('starts its wait again after a failed beat, so a database failover never looks like dead nodes', async () => {
    const takeover = await startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos() });
    await vi.advanceTimersByTimeAsync(40);
    store.beat.mockRejectedValueOnce(new Error('connection terminated'));
    await vi.advanceTimersByTimeAsync(30);
    expect(store.sweep).not.toHaveBeenCalled();
    expect(events).toContainEqual({ kind: 'heartbeat-failed', error: 'connection terminated' });
    await vi.advanceTimersByTimeAsync(60);
    expect(store.sweep).toHaveBeenCalled();
    await takeover.stop();
  });

  it('sweeps only once DBOS has launched, and reports what it took over', async () => {
    store.sweep.mockResolvedValue({ executors: ['site-1'], workflows: 4 });
    const waiting = await startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos(false) });
    await vi.advanceTimersByTimeAsync(100);
    expect(store.sweep).not.toHaveBeenCalled();
    await waiting.stop();
    const launched = await startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos(true) });
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toContainEqual({ kind: 'took-over', executors: ['site-1'], workflows: 4 });
    await launched.stop();
  });

  it('looks for its own lost runs on every beat once DBOS has launched, without waiting out the stale window', async () => {
    const waiting = await startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos(false) });
    await vi.advanceTimersByTimeAsync(30);
    expect(store.lostPass).not.toHaveBeenCalled();
    await waiting.stop();
    store.lostPass.mockResolvedValueOnce(0).mockResolvedValueOnce(3).mockRejectedValueOnce(new Error('connection terminated'));
    const takeover = await startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos() });
    await vi.advanceTimersByTimeAsync(35);
    expect(events).toEqual([{ kind: 'resumed-lost', workflows: 3 }, { kind: 'lost-runs-failed', error: 'connection terminated' }]);
    expect(store.sweep).not.toHaveBeenCalled();
    await takeover.stop();
  });

  it('skips the lost-run pass on a failed beat', async () => {
    const takeover = await startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos() });
    store.beat.mockRejectedValue(new Error('connection terminated'));
    await vi.advanceTimersByTimeAsync(35);
    expect(store.lostPass).not.toHaveBeenCalled();
    await takeover.stop();
  });

  it('refuses to start while another live process beats under the same executor id', async () => {
    store.beat.mockResolvedValue(false);
    store.rivalBeat.mockResolvedValueOnce('10:00:00').mockResolvedValueOnce('10:00:05');
    const started = startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos() });
    const refused = expect(started).rejects.toThrow('executor site-1-node-1 is running on another node; give each node its own executor id');
    await vi.advanceTimersByTimeAsync(30);
    await refused;
    expect(store.end).toHaveBeenCalled();
  });

  it('takes the row of a crashed process whose beats stopped', async () => {
    store.beat.mockResolvedValueOnce(false);
    store.rivalBeat.mockResolvedValue('10:00:00');
    store.claimFrom.mockResolvedValue(true);
    const started = startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos() });
    await vi.advanceTimersByTimeAsync(30);
    const takeover = await started;
    expect(store.claimFrom).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ executorId: 'site-1-node-1' }), '10:00:00');
    await takeover.stop();
  });

  it('reports a duplicate that appears later and stops sweeping', async () => {
    const takeover = await startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos() });
    store.beat.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toContainEqual({ kind: 'duplicate-executor', executorId: 'site-1-node-1' });
    expect(store.sweep).not.toHaveBeenCalled();
    await takeover.stop();
  });

  it('forgets its heartbeat and closes its pool on stop', async () => {
    const takeover = await startExecutorTakeover({ ...OPTS, onEvent, dbos: dbos() });
    await takeover.stop();
    expect(store.forget).toHaveBeenCalledWith(expect.anything(), 'site-1-node-1', expect.any(String));
    expect(store.end).toHaveBeenCalled();
  });
});
