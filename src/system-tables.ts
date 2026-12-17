const DEFAULT_SCHEMA = 'dbos';
const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** DBOS's workflow_status table in `schema`, quoted; a schema name that is not a plain identifier throws. */
export function workflowStatusTable(schema = DEFAULT_SCHEMA): string {
  if (!SCHEMA_NAME.test(schema)) throw new Error(`Invalid DBOS system schema name: ${schema}`);
  return `"${schema}".workflow_status`;
}
