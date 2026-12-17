/**
 * One pass of the takeover: find executors that hold pending workflows but
 * have stopped beating, and hand those workflows back to DBOS's queues so a
 * live node runs them on from their last recorded step.
 */

import { Error as DBOSErrors, type WorkflowStatus } from '@dbos-inc/dbos-sdk';

import { workflowStatusTable } from '../system-tables';
import { liveExecutors, type Querier } from './heartbeats';

export interface SweepDbos {
  listWorkflows(input: { status: 'PENDING'; executorId: string[]; applicationVersion: string }): Promise<WorkflowStatus[]>;
  resumeWorkflows(workflowIDs: string[], options?: { queueName?: string }): Promise<unknown>;
}

export interface SweepScope {
  dbos: SweepDbos;
  /** This node's executor id; its own workflows are DBOS's to recover. */
  executorId: string;
  /** Only workflows of this version: DBOS runs a queued workflow only on a node of its version. */
  applicationVersion: string;
  staleMs: number;
  schema?: string;
}

export interface TakenOver {
  executors: string[];
  workflows: number;
}

/** Executors other than this one that hold pending workflows of this version. */
export function pendingExecutorsSql(schema?: string): string {
  return `SELECT DISTINCT executor_id FROM ${workflowStatusTable(schema)}
    WHERE status = 'PENDING' AND application_version = $1 AND executor_id IS NOT NULL AND executor_id <> $2`;
}

/** Workflow ids by the queue each was on; undefined is DBOS's internal queue. */
export function byQueue(workflows: WorkflowStatus[]): Map<string | undefined, string[]> {
  const groups = new Map<string | undefined, string[]>();
  for (const w of workflows) groups.set(w.queueName, [...(groups.get(w.queueName) ?? []), w.workflowID]);
  return groups;
}

/** Resume a group in one call; if one of them is gone, resume the rest one by one. */
export async function resumeGroup(dbos: Pick<SweepDbos, 'resumeWorkflows'>, ids: string[], queueName: string | undefined): Promise<number> {
  const options = queueName ? { queueName } : undefined;
  try {
    await dbos.resumeWorkflows(ids, options);
    return ids.length;
  } catch (err) {
    if (!(err instanceof DBOSErrors.DBOSNonExistentWorkflowError)) throw err;
    let resumed = 0;
    for (const id of ids) {
      try {
        await dbos.resumeWorkflows([id], options);
        resumed++;
      } catch (e) {
        if (!(e instanceof DBOSErrors.DBOSNonExistentWorkflowError)) throw e;
      }
    }
    return resumed;
  }
}

/** The pass, run by the node holding the sweep lock; undefined when every executor with pending work is alive. */
export async function sweep(db: Querier, scope: SweepScope): Promise<TakenOver | undefined> {
  // 1. Executors still beating, 2. executors holding pending work, 3. the dead ones' workflows back to their queues.
  const live = await liveExecutors(db, scope.staleMs);
  const { rows } = await db.query(pendingExecutorsSql(scope.schema), [scope.applicationVersion, scope.executorId]);
  const dead = rows.map((r) => r.executor_id as string).filter((id) => !live.has(id));
  if (dead.length === 0) return undefined;
  const workflows = await scope.dbos.listWorkflows({ status: 'PENDING', executorId: dead, applicationVersion: scope.applicationVersion });
  let resumed = 0;
  for (const [queueName, ids] of byQueue(workflows)) resumed += await resumeGroup(scope.dbos, ids, queueName);
  return { executors: dead, workflows: resumed };
}
