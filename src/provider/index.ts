import { DBOSClient, Error as DBOSErrors } from '@dbos-inc/dbos-sdk';
import {
  DELIVERY_RESULT,
  type LTDeliveryResult,
  type LTDurableProvider,
  type LTExecutionExportOptions,
  type LTJobStatus,
  type LTWaitOutcome,
  type LTWaitRef,
  type LTWorkflowExecution,
  type LTWorkflowListQuery,
  type LTWorkflowPage,
  type LTWorkflowStartInput,
} from '@hotmeshio/long-tail';

import { COUNT_POOL_SIZE, PROVIDER_NAME, STEP_PAGE_SIZE } from '../constants';
import { systemPool } from '../system-pool';
import { createWorkflowCounter, listFilter, type WorkflowCounter } from './list';
import { isTerminal, toJobStatus } from './status';
import { buildExecution, type DbosStep } from './steps-map';

export interface DbosProviderConfig {
  /** The DBOS system database the application uses. */
  systemDatabaseUrl: string;
  /** Postgres schema of the DBOS system tables, when not the default. */
  systemDatabaseSchemaName?: string;
}

/** The subset of DBOSClient the provider calls. */
export type DbosClientLike = Pick<DBOSClient, 'getWorkflow' | 'listWorkflows' | 'listWorkflowSteps' | 'send' | 'enqueue' | 'cancelWorkflow' | 'destroy'>;

export interface DbosProvider extends LTDurableProvider {
  /** Release the client's and the counter's database pools. */
  close(): Promise<void>;
}

/** A Long Tail durable provider for workflows running on DBOS. */
export async function dbosProvider(config: DbosProviderConfig): Promise<DbosProvider> {
  if (!config?.systemDatabaseUrl) throw new Error('dbosProvider: systemDatabaseUrl is required');
  const client = await DBOSClient.create({
    systemDatabaseUrl: config.systemDatabaseUrl,
    ...(config.systemDatabaseSchemaName ? { systemDatabaseSchemaName: config.systemDatabaseSchemaName } : {}),
  });
  // DBOSClient lists but does not count; the executions list needs a total.
  const pool = systemPool({ connectionString: config.systemDatabaseUrl, max: COUNT_POOL_SIZE });
  const provider = createDbosProvider(client, createWorkflowCounter(pool, config.systemDatabaseSchemaName));
  return {
    ...provider,
    async close() {
      await provider.close();
      await pool.end();
    },
  };
}

/** Without a counter the provider does not list. */
export function createDbosProvider(client: DbosClientLike, countWorkflows?: WorkflowCounter): DbosProvider {
  return {
    name: PROVIDER_NAME,
    capabilities: { native: false, execution: true, terminate: true, list: !!countWorkflows, start: true },

    async deliver(ref: LTWaitRef, outcome: LTWaitOutcome): Promise<LTDeliveryResult> {
      // A send to a workflow that finished or failed is stored and never read, so check first.
      const status = await client.getWorkflow(ref.workflowId);
      if (!status || isTerminal(status.status)) return DELIVERY_RESULT.GONE;
      try {
        await client.send(ref.workflowId, outcome, ref.waitKey, outcome.escalationId);
        return DELIVERY_RESULT.DELIVERED;
      } catch (err) {
        if (err instanceof DBOSErrors.DBOSNonExistentWorkflowError) return DELIVERY_RESULT.GONE;
        throw err;
      }
    },

    /** Enqueues on the queue the config names; the app declares it with `new WorkflowQueue(name)`. */
    async start({ workflowType, workflowId, taskQueue, args }: LTWorkflowStartInput): Promise<void> {
      await client.enqueue({ queueName: taskQueue, workflowName: workflowType, workflowID: workflowId }, ...args);
    },

    async describe(workflowId: string): Promise<LTJobStatus> {
      return toJobStatus(workflowId, await client.getWorkflow(workflowId));
    },

    async export(workflowId: string, options?: LTExecutionExportOptions): Promise<LTWorkflowExecution> {
      const status = await client.getWorkflow(workflowId);
      if (!status) throw new Error(`DBOS workflow ${workflowId} not found`);
      return buildExecution(status, await allSteps(client, workflowId), options);
    },

    async terminate(workflowId: string): Promise<void> {
      await client.cancelWorkflow(workflowId);
    },

    ...(countWorkflows ? {
      async list(query: LTWorkflowListQuery): Promise<LTWorkflowPage> {
        const filter = listFilter(query);
        const [rows, total] = await Promise.all([
          client.listWorkflows({ ...filter, limit: query.limit, offset: query.offset, sortDesc: true, loadInput: false, loadOutput: false }),
          countWorkflows(query),
        ]);
        return { workflows: rows.map((row) => toJobStatus(row.workflowID, row)), total };
      },
    } : {}),

    close: () => client.destroy(),
  };
}

async function allSteps(client: DbosClientLike, workflowId: string): Promise<DbosStep[]> {
  const steps: DbosStep[] = [];
  for (let offset = 0; ; offset += STEP_PAGE_SIZE) {
    const page = (await client.listWorkflowSteps(workflowId, { limit: STEP_PAGE_SIZE, offset })) ?? [];
    steps.push(...page);
    if (page.length < STEP_PAGE_SIZE) return steps;
  }
}

export { buildExecution, type DbosStep } from './steps-map';
export { toJobStatus, toJobState, isTerminal } from './status';
export { createWorkflowCounter, countWorkflowsSql, listFilter, LIST_STATE_STATUSES, type WorkflowCounter } from './list';
