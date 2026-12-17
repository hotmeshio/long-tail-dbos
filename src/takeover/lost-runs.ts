/**
 * A run can leave this process while its workflow stays pending under this
 * node's executor id: the database failed with an error DBOS does not retry,
 * and the failure could not be recorded either. The node is alive and
 * beating, so no other node takes the workflow over, and DBOS recovers its
 * own pending workflows only at launch. This pass finds those workflows and
 * hands them back to their queues.
 */

import { dirname, join } from 'path';

import { workflowStatusTable } from '../system-tables';
import type { Querier } from './heartbeats';
import { resumeGroup, type SweepDbos } from './sweep';

/** Passes in a row a pending workflow must be missing from this process before it counts as lost. */
export const LOST_AFTER_PASSES = 3;

export interface LostRunScope {
  dbos: Pick<SweepDbos, 'resumeWorkflows'>;
  executorId: string;
  applicationVersion: string;
  /** Whether this process holds a run of the workflow. */
  isRunning: (workflowID: string) => boolean;
  schema?: string;
}

export interface LostRunWatch {
  /** One pass; the number of workflows handed back to their queues. */
  pass(db: Querier): Promise<number>;
}

/** This node's pending workflows of this version, with the queue each was on. */
export function ownPendingSql(schema?: string): string {
  return `SELECT workflow_uuid, queue_name FROM ${workflowStatusTable(schema)}
    WHERE status = 'PENDING' AND application_version = $1 AND executor_id = $2`;
}

/**
 * Reads DBOS's own record of the runs this process holds. DBOS does not
 * export it, so it is loaded from beside the package entry and checked here:
 * a DBOS release that moves it fails at start, not during an outage.
 */
export function runningInThisProcess(): (workflowID: string) => boolean {
  const file = join(dirname(require.resolve('@dbos-inc/dbos-sdk')), 'dbos-executor.js');
  const executor: unknown = require(file).DBOSExecutor;
  if (typeof executor !== 'function' || !('globalInstance' in executor)) {
    throw new Error(`long-tail-dbos: this DBOS release has no DBOSExecutor.globalInstance in ${file}; lost runs cannot be found`);
  }
  const DBOSExecutor = executor as { globalInstance?: { systemDatabase?: { checkForRunningWorkflow?: (workflowID: string) => boolean } } };
  return (workflowID) => {
    const db = DBOSExecutor.globalInstance?.systemDatabase;
    if (typeof db?.checkForRunningWorkflow !== 'function') {
      throw new Error('long-tail-dbos: this DBOS release has no checkForRunningWorkflow; lost runs cannot be found');
    }
    return db.checkForRunningWorkflow(workflowID);
  };
}

/** Watches for this node's lost runs across passes. */
export function watchLostRuns(scope: LostRunScope): LostRunWatch {
  // Passes each pending workflow has been missing for. DBOS marks a workflow pending a moment before it holds the run.
  let missing = new Map<string, number>();
  return {
    async pass(db) {
      const { rows } = await db.query(ownPendingSql(scope.schema), [scope.applicationVersion, scope.executorId]);
      const seen = new Map<string, number>();
      const lost = new Map<string | undefined, string[]>();
      for (const row of rows) {
        const id = row.workflow_uuid as string;
        if (scope.isRunning(id)) continue;
        const passes = (missing.get(id) ?? 0) + 1;
        if (passes < LOST_AFTER_PASSES) {
          seen.set(id, passes);
          continue;
        }
        const queueName = (row.queue_name as string | null) ?? undefined;
        lost.set(queueName, [...(lost.get(queueName) ?? []), id]);
      }
      missing = seen;
      let resumed = 0;
      for (const [queueName, ids] of lost) resumed += await resumeGroup(scope.dbos, ids, queueName);
      return resumed;
    },
  };
}
