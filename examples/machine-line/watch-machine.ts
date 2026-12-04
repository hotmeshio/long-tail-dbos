/**
 * watchMachine on DBOS: one step that listens to a machine. It parks a
 * machine-watch row on the machine's role and sleeps; the gateway adds the
 * events the watch takes, keeps its aggregates, and resolves the row when its
 * `until` holds. The workflow wakes once, with what held, the aggregates and
 * the items.
 */

import { DBOS } from '@dbos-inc/dbos-sdk';
import { machineWatch, type CommandTarget, type WatchItem, type WatchResolution, type WatchSpec } from '@hotmeshio/long-tail/machines/contracts';

import { conditional, type LTAccumulatorResult, type LTEnvelope } from '../../src';

export const WATCH_MACHINE_WORKFLOW = 'watchMachine';

export interface WatchMachineInput extends CommandTarget {
  /** Names this watch; part of the signal key. */
  requestKey: string;
  spec: WatchSpec;
  /** How long to wait if the gateway never resolves it. */
  timeout?: string;
}

export interface WatchMachineResult {
  machineId: string;
  cancelled?: true;
  trigger?: string;
  matched?: string | null;
  aggregate?: Record<string, unknown>;
  items?: string[];
}

export const watchSignalKey = (requestKey: string) => `machine-watch-${requestKey}`;

async function watchMachineFn(envelope: LTEnvelope<WatchMachineInput>): Promise<{ data: WatchMachineResult }> {
  const { requestKey, spec, timeout, ...target } = envelope.data;
  const key = watchSignalKey(requestKey);
  const seen = await conditional<LTAccumulatorResult<WatchItem, WatchResolution>>(key, {
    ...machineWatch(target, spec), accumulate: {}, timeout: timeout ?? '1h', signalKey: key,
  });
  if (!seen) return { data: { machineId: target.machineId, cancelled: true } };
  return {
    data: {
      machineId: target.machineId, trigger: seen.$trigger, matched: seen.matched ?? null, aggregate: seen.aggregate ?? {},
      items: seen.$accumulated.map((item) => item.itemKey),
    },
  };
}

export const watchMachine = DBOS.registerWorkflow(watchMachineFn, { name: WATCH_MACHINE_WORKFLOW });
