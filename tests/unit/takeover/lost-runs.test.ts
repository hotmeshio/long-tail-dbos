import { describe, it, expect, vi } from 'vitest';
import { Error as DBOSErrors } from '@dbos-inc/dbos-sdk';

import { LOST_AFTER_PASSES, ownPendingSql, runningInThisProcess, watchLostRuns } from '../../../src/takeover/lost-runs';

const row = (workflow_uuid: string, queue_name: string | null = null) => ({ workflow_uuid, queue_name });
const db = (rows: () => ReturnType<typeof row>[]) => ({ query: vi.fn(async () => ({ rows: rows() })) });

function rig(running: Set<string>) {
  const dbos = { resumeWorkflows: vi.fn(async (_ids: string[], _options?: { queueName?: string }) => undefined) };
  const watch = watchLostRuns({ dbos, executorId: 'node-1', applicationVersion: 'v1', isRunning: (id) => running.has(id) });
  return { dbos, watch };
}

async function passes(watch: { pass(db: any): Promise<number> }, d: ReturnType<typeof db>, n: number): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(await watch.pass(d));
  return out;
}

describe('lost runs', () => {
  it('reads this node\'s pending workflows of its version, from a checked schema', async () => {
    expect(ownPendingSql('dbos')).toContain('"dbos".workflow_status');
    expect(ownPendingSql()).toContain("status = 'PENDING' AND application_version = $1 AND executor_id = $2");
    expect(() => ownPendingSql('dbos; drop')).toThrow('Invalid DBOS system schema name');
    const d = db(() => []);
    await rig(new Set()).watch.pass(d);
    expect(d.query).toHaveBeenCalledWith(expect.any(String), ['v1', 'node-1']);
  });

  it('leaves alone every pending workflow this process is running', async () => {
    const { dbos, watch } = rig(new Set(['twin-1', 'order-1']));
    expect(await passes(watch, db(() => [row('twin-1'), row('order-1', 'orders')]), LOST_AFTER_PASSES + 1)).toEqual([0, 0, 0, 0]);
    expect(dbos.resumeWorkflows).not.toHaveBeenCalled();
  });

  it('hands a workflow back to its queue once it has been missing for every pass in a row', async () => {
    const { dbos, watch } = rig(new Set(['twin-2']));
    const d = db(() => [row('twin-1'), row('twin-2'), row('order-1', 'orders')]);
    expect(await passes(watch, d, LOST_AFTER_PASSES)).toEqual([0, 0, 2]);
    expect(dbos.resumeWorkflows).toHaveBeenCalledWith(['twin-1'], undefined);
    expect(dbos.resumeWorkflows).toHaveBeenCalledWith(['order-1'], { queueName: 'orders' });
  });

  it('starts the count again for a workflow that DBOS was still picking up', async () => {
    const running = new Set<string>();
    const { dbos, watch } = rig(running);
    const d = db(() => [row('twin-1')]);
    await passes(watch, d, LOST_AFTER_PASSES - 1);
    running.add('twin-1');
    await watch.pass(d);
    running.delete('twin-1');
    expect(await passes(watch, d, LOST_AFTER_PASSES - 1)).toEqual([0, 0]);
    expect(dbos.resumeWorkflows).not.toHaveBeenCalled();
  });

  it('counts a resumed workflow from nothing if it is ever lost again', async () => {
    const { dbos, watch } = rig(new Set());
    const d = db(() => [row('twin-1')]);
    expect(await passes(watch, d, LOST_AFTER_PASSES + 1)).toEqual([0, 0, 1, 0]);
    expect(dbos.resumeWorkflows).toHaveBeenCalledTimes(1);
  });

  it('resumes the rest when one of them is gone by the time it is resumed', async () => {
    const { dbos, watch } = rig(new Set());
    dbos.resumeWorkflows.mockImplementation(async (ids: string[]) => {
      if (ids.includes('b')) throw new DBOSErrors.DBOSNonExistentWorkflowError('b is gone');
    });
    expect(await passes(watch, db(() => [row('a'), row('b')]), LOST_AFTER_PASSES)).toEqual([0, 0, 1]);
  });

  it('finds DBOS\'s record of running workflows in the installed release, and says none run before launch', () => {
    expect(() => runningInThisProcess()('twin-1')).toThrow('no checkForRunningWorkflow');
  });
});
