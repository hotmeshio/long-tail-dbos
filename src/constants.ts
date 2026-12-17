/** Step names the shim registers; they appear in the DBOS step list. */
export const STEP = {
  OPEN: 'lt.open',
  CLOSE: 'lt.close',
  READ: 'lt.read',
  /** Prefix of a tool call's step name: `lt.tool:<server>/<tool>`. */
  TOOL: 'lt.tool',
} as const;

/** Reserved DBOS operation names (they appear in listWorkflowSteps). */
export const DBOS_OP = {
  RECV: 'DBOS.recv',
  SLEEP: 'DBOS.sleep',
  SEND: 'DBOS.send',
  GET_RESULT: 'DBOS.getResult',
  GET_STATUS: 'getStatus',
} as const;

/** DBOS operations that are bookkeeping, not work. */
export const DBOS_SYSTEM_STEPS: readonly string[] = [
  'DBOS.now',
  'DBOS.randomUUID',
  'DBOS.setEvent',
  'DBOS.getEvent',
  'DBOS.writeStream',
  'DBOS.closeStream',
  'DBOS.readStream',
  'DBOS.send',
  'getStatus',
];

export const PROVIDER_NAME = 'dbos';

export const WAIT_DEFAULTS = {
  /** Added to the SLA so Long Tail's expiry reaches the workflow before the recv deadline. */
  GRACE_SECONDS: 10 * 60,
  /** Length of one park when the wait has no SLA and no `maxWaitSeconds`. */
  MAX_WAIT_SECONDS: 365 * 24 * 60 * 60,
  OPEN_ATTEMPTS: 10,
  REQUEST_TIMEOUT_MS: 15_000,
} as const;

export const LT_PATHS = {
  OPEN_WAIT: '/api/escalations/waits',
  CANCEL: (escalationId: string) => `/api/escalations/${encodeURIComponent(escalationId)}/cancel`,
  ESCALATION: (escalationId: string) => `/api/escalations/${encodeURIComponent(escalationId)}`,
  TOOL_CALL: (server: string, tool: string) => `/api/mcp/servers/${encodeURIComponent(server)}/tools/${encodeURIComponent(tool)}/call`,
} as const;

/** Long Tail SDK operations; an in-process call's LongTailRequestError names one as its context url. */
export const LT_OPERATIONS = {
  OPEN_WAIT: 'escalations.openWait',
  ESCALATION: 'escalations.get',
  CANCEL: 'escalations.cancel',
  TOOL_CALL: 'mcp.callTool',
} as const;

/** The context method of an in-process call's LongTailRequestError. */
export const IN_PROCESS_METHOD = 'SDK';

export const STEP_PAGE_SIZE = 500;

/** Connections the provider keeps for counting workflows in the executions list. */
export const COUNT_POOL_SIZE = 2;

/** Reason sent when the recv deadline passes before Long Tail delivered an outcome. */
export const CLOSE_REASON_DEADLINE = 'wait-deadline';

export const ESCALATION_STATUS = {
  PENDING: 'pending',
  RESOLVED: 'resolved',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
} as const;

/** How often each node writes its heartbeat, and how long without one before a node counts as dead. */
export const TAKEOVER_DEFAULTS = {
  HEARTBEAT_MS: 5_000,
  /** Longer than a database failover, so a failover never looks like dead nodes. */
  STALE_MS: 60_000,
} as const;

/**
 * Sessions on the system database ask the server to probe a silent peer after 5 s, every 2 s, and
 * end its session after 3 misses. A node that loses power mid-sweep sends nothing, so without them
 * its session would hold the sweep lock for the OS default of two hours, and no node could take over.
 */
export const SYSTEM_SESSION_OPTIONS = '-c tcp_keepalives_idle=5 -c tcp_keepalives_interval=2 -c tcp_keepalives_count=3';

/** Where the heartbeats live in the system database, and the advisory lock keys that guard them. */
export const TAKEOVER_STORE = {
  SCHEMA: 'long_tail_dbos',
  TABLE: 'executor_heartbeats',
  SCHEMA_LOCK: 'long_tail_dbos.schema',
  SWEEP_LOCK: 'long_tail_dbos.takeover',
} as const;
