/**
 * Self-hosted DBOS recovers a node's workflows only when a node with the same
 * executor id launches again. On a site with several nodes, a node that dies
 * and stays down would leave its workflows waiting. The takeover closes that
 * gap: every node beats into the system database, and a live node hands a
 * dead node's pending workflows back to DBOS's queues, where any live node of
 * the same application version runs them on from their last recorded step.
 *
 * Every node also watches for its own lost runs (see lost-runs.ts), which is
 * the part that matters on a single node, where there is nothing to take over.
 */

import { randomUUID } from 'crypto';

import { DBOS } from '@dbos-inc/dbos-sdk';
import type { Pool } from 'pg';

import { TAKEOVER_DEFAULTS } from '../constants';
import { systemPool } from '../system-pool';
import { beat, claimFrom, ensureHeartbeats, forget, rivalBeat, withSweepLock, type Beat } from './heartbeats';
import { runningInThisProcess, watchLostRuns } from './lost-runs';
import { sweep, type SweepDbos, type TakenOver } from './sweep';

export type TakeoverEvent =
  | ({ kind: 'took-over' } & TakenOver)
  | { kind: 'duplicate-executor'; executorId: string }
  | { kind: 'heartbeat-failed'; error: string }
  | { kind: 'sweep-failed'; error: string }
  | { kind: 'resumed-lost'; workflows: number }
  | { kind: 'lost-runs-failed'; error: string };

export interface ExecutorTakeoverOptions {
  systemDatabaseUrl: string;
  systemDatabaseSchemaName?: string;
  /** The executor id and version this node gives DBOS.setConfig. */
  executorId: string;
  applicationVersion: string;
  heartbeatMs?: number;
  staleMs?: number;
  onEvent?: (event: TakeoverEvent) => void;
  /** For tests. */
  dbos?: SweepDbos & { isInitialized(): boolean };
  /** For tests: whether this process holds a run of the workflow. */
  isRunning?: (workflowID: string) => boolean;
}

export interface ExecutorTakeover {
  /** Stop beating and forget this node's heartbeat, so no one waits for it to go stale. */
  stop(): Promise<void>;
}

const POOL_SIZE = 2;
/** Beats this far apart broke the run (a frozen process, a lost database), so the node waits out `staleMs` again. */
const GAP_BEATS = 3;

function logEvent(event: TakeoverEvent): void {
  if (event.kind === 'took-over') DBOS.logger.info(`long-tail-dbos: took over ${event.workflows} workflows from ${event.executors.join(', ')}`);
  else if (event.kind === 'resumed-lost') DBOS.logger.warn(`long-tail-dbos: resumed ${event.workflows} workflows this node had lost its runs of`);
  else if (event.kind === 'duplicate-executor') DBOS.logger.error(`long-tail-dbos: executor ${event.executorId} is beating on another node too`);
  else DBOS.logger.warn(`long-tail-dbos: ${event.kind}: ${event.error}`);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Take this node's heartbeat row, or throw if another live process holds it. */
async function claim(pool: Pool, b: Beat, heartbeatMs: number): Promise<void> {
  if (await beat(pool, b)) return;
  // A row that keeps advancing belongs to a live process; one that stopped is a crash this node restarts from.
  const first = await rivalBeat(pool, b.executorId, b.instance);
  await pause(heartbeatMs * 2);
  const second = await rivalBeat(pool, b.executorId, b.instance);
  if (second === undefined && (await beat(pool, b))) return;
  if (second === first && first !== undefined && (await claimFrom(pool, b, first))) return;
  throw new Error(`long-tail-dbos: executor ${b.executorId} is running on another node; give each node its own executor id`);
}

/**
 * Start beating for this node and taking over dead nodes' workflows. Call it
 * before DBOS.launch(), so a second process under the same executor id is
 * refused before DBOS recovers anything; sweeps begin once DBOS has launched.
 */
export async function startExecutorTakeover(opts: ExecutorTakeoverOptions): Promise<ExecutorTakeover> {
  const heartbeatMs = opts.heartbeatMs ?? TAKEOVER_DEFAULTS.HEARTBEAT_MS;
  const staleMs = opts.staleMs ?? TAKEOVER_DEFAULTS.STALE_MS;
  if (!opts.executorId) throw new Error('startExecutorTakeover: executorId is required');
  if (staleMs <= heartbeatMs * GAP_BEATS) throw new Error('startExecutorTakeover: staleMs must be longer than three heartbeats');
  const onEvent = opts.onEvent ?? logEvent;
  const dbos = opts.dbos ?? DBOS;
  const lostRuns = watchLostRuns({
    dbos, executorId: opts.executorId, applicationVersion: opts.applicationVersion,
    isRunning: opts.isRunning ?? runningInThisProcess(), schema: opts.systemDatabaseSchemaName,
  });
  const pool = systemPool({ connectionString: opts.systemDatabaseUrl, max: POOL_SIZE });
  const b: Beat = { executorId: opts.executorId, instance: randomUUID(), appVersion: opts.applicationVersion, staleMs };

  try {
    await ensureHeartbeats(pool);
    await claim(pool, b, heartbeatMs);
  } catch (err) {
    await pool.end();
    throw err;
  }

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  // When this node's unbroken run of beats began; it takes over nothing until the run is `staleMs` long.
  let runSince: number | undefined;
  let lastBeat: number | undefined;

  const sweepIfDue = async (now: number) => {
    if (runSince === undefined || now - runSince < staleMs || !dbos.isInitialized()) return;
    try {
      const taken = await withSweepLock(pool, (client) => sweep(client, {
        dbos, executorId: opts.executorId, applicationVersion: opts.applicationVersion, staleMs, schema: opts.systemDatabaseSchemaName,
      }));
      if (taken) onEvent({ kind: 'took-over', ...taken });
    } catch (err) {
      onEvent({ kind: 'sweep-failed', error: (err as Error).message });
    }
  };

  const resumeLostRuns = async () => {
    if (!dbos.isInitialized()) return;
    try {
      const workflows = await lostRuns.pass(pool);
      if (workflows > 0) onEvent({ kind: 'resumed-lost', workflows });
    } catch (err) {
      onEvent({ kind: 'lost-runs-failed', error: (err as Error).message });
    }
  };

  const tick = async () => {
    const now = performance.now();
    try {
      if (!(await beat(pool, b))) {
        runSince = undefined;
        onEvent({ kind: 'duplicate-executor', executorId: opts.executorId });
        return;
      }
    } catch (err) {
      runSince = undefined;
      onEvent({ kind: 'heartbeat-failed', error: (err as Error).message });
      return;
    }
    if (lastBeat !== undefined && now - lastBeat > heartbeatMs * GAP_BEATS) runSince = undefined;
    lastBeat = now;
    runSince ??= now;
    await resumeLostRuns();
    await sweepIfDue(now);
  };

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = tick().finally(schedule);
    }, heartbeatMs);
  };
  schedule();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running?.catch(() => undefined);
      await forget(pool, b.executorId, b.instance).catch(() => undefined);
      await pool.end();
    },
  };
}
