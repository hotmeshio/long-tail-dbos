import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@dbos-inc/dbos-sdk', async () => (await import('../../../helpers/scripted-waits')).dbosStub);
vi.mock('../../../../src', async () => ({ conditional: (await import('../../../helpers/scripted-waits')).conditional }));

import { waits } from '../../../helpers/scripted-waits';
import { watchMachine, watchSignalKey, type WatchMachineInput } from '../../../../examples/machine-line/watch-machine';

const WATCH: WatchMachineInput = {
  siteId: 'site-1', lineId: 'line-1', machineId: 'press-01', role: 'line-bond', requestKey: 'w-1',
  spec: { take: { started: {} }, aggregate: { percent: { from: 'progress.percent', reduce: 'latest' } }, until: { on: 'finished' } },
};
const run = (input: WatchMachineInput) => watchMachine({ data: input, metadata: {}, lt: {} });

describe('watchMachine on DBOS', () => {
  beforeEach(() => waits.reset());

  it('parks a watch row on the machine\'s role as an accumulator, and returns what held', async () => {
    waits.on('machine-watch-w-1', {
      machineId: 'press-01', matched: 'on:finished', aggregate: { percent: 100 }, $trigger: 'resolve',
      $accumulated: [{ itemKey: 'seed', at: '2026-12-03T10:00:00.000Z' }, { itemKey: 'started:U1', at: '2026-12-03T10:01:00.000Z' }],
    });
    await expect(run(WATCH)).resolves.toEqual({
      data: { machineId: 'press-01', trigger: 'resolve', matched: 'on:finished', aggregate: { percent: 100 }, items: ['seed', 'started:U1'] },
    });
    const { config } = waits.byKey(watchSignalKey('w-1'));
    expect(config).toMatchObject({ role: 'line-bond', type: 'machine-watch', accumulate: {}, timeout: '1h', signalKey: 'machine-watch-w-1' });
    expect(config.metadata).toMatchObject({ siteId: 'site-1', lineId: 'line-1', machineId: 'press-01' });
    expect(config.envelope).toEqual({ watch: WATCH.spec });
  });

  it('reads a cancelled watch as cancelled', async () => {
    waits.on('machine-watch-w-2', null);
    await expect(run({ ...WATCH, requestKey: 'w-2' })).resolves.toEqual({ data: { machineId: 'press-01', cancelled: true } });
  });

  it('throws on a malformed spec before parking anything', async () => {
    await expect(run({ ...WATCH, requestKey: 'w-3', spec: { take: { printing: {} } } as any })).rejects.toThrow('machineWatch(press-01): take names printing');
  });
});
