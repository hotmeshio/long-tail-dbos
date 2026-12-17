import { describe, it, expect, vi } from 'vitest';
import { Error as DBOSErrors } from '@dbos-inc/dbos-sdk';

import { byQueue, pendingExecutorsSql, sweep } from '../../../src/takeover/sweep';

const wf = (workflowID: string, executorId: string, queueName?: string) => ({ workflowID, executorId, queueName, status: 'PENDING' }) as any;

/** Live executors answer the heartbeat query; pending holders answer the workflow_status query. */
function db(live: string[], holders: string[]) {
  return {
    query: vi.fn(async (sql: string) => ({
      rows: sql.includes('workflow_status') ? holders.map((executor_id) => ({ executor_id })) : live.map((executor_id) => ({ executor_id })),
    })),
  };
}

function dbos(workflows: any[]) {
  return { listWorkflows: vi.fn(async () => workflows), resumeWorkflows: vi.fn(async (_ids: string[], _options?: { queueName?: string }) => undefined) };
}

const scope = (d: ReturnType<typeof dbos>) => ({ dbos: d, executorId: 'node-1', applicationVersion: 'v1', staleMs: 60_000 });

describe('takeover sweep', () => {
  it('reads pending executors of this version other than this node, from a checked schema', () => {
    expect(pendingExecutorsSql('dbos')).toContain('"dbos".workflow_status');
    expect(pendingExecutorsSql()).toContain("status = 'PENDING' AND application_version = $1");
    expect(() => pendingExecutorsSql('dbos; drop')).toThrow('Invalid DBOS system schema name');
  });

  it('takes nothing while every executor with pending work is beating', async () => {
    const d = dbos([]);
    expect(await sweep(db(['node-2'], ['node-2']), scope(d))).toBeUndefined();
    expect(d.listWorkflows).not.toHaveBeenCalled();
  });

  it('hands a dead executor\'s workflows back to the queues they were on', async () => {
    const d = dbos([wf('twin-1', 'node-2'), wf('order-1', 'node-2', 'orders'), wf('twin-2', 'node-2')]);
    const taken = await sweep(db(['node-3'], ['node-2', 'node-3']), scope(d));
    expect(d.listWorkflows).toHaveBeenCalledWith({ status: 'PENDING', executorId: ['node-2'], applicationVersion: 'v1' });
    expect(d.resumeWorkflows).toHaveBeenCalledWith(['twin-1', 'twin-2'], undefined);
    expect(d.resumeWorkflows).toHaveBeenCalledWith(['order-1'], { queueName: 'orders' });
    expect(taken).toEqual({ executors: ['node-2'], workflows: 3 });
  });

  it('counts an executor that never beat as dead, such as the id a site ran under before', async () => {
    const d = dbos([wf('twin-1', 'site-1')]);
    expect(await sweep(db([], ['site-1']), scope(d))).toEqual({ executors: ['site-1'], workflows: 1 });
  });

  it('resumes the rest one by one when a workflow is gone between the list and the resume', async () => {
    const d = dbos([wf('a', 'node-2'), wf('b', 'node-2')]);
    d.resumeWorkflows.mockImplementation(async (ids: string[]) => {
      if (ids.includes('b')) throw new DBOSErrors.DBOSNonExistentWorkflowError('b is gone');
    });
    expect(await sweep(db([], ['node-2']), scope(d))).toEqual({ executors: ['node-2'], workflows: 1 });
  });

  it('groups workflow ids by queue', () => {
    expect([...byQueue([wf('a', 'x', 'q'), wf('b', 'x'), wf('c', 'x', 'q')])]).toEqual([['q', ['a', 'c']], [undefined, ['b']]]);
  });
});
