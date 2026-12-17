import { describe, it, expect } from 'vitest';

import { workflowStatusTable } from '../../src/system-tables';

describe('DBOS system tables', () => {
  it('quotes workflow_status in the dbos schema by default, or the one given', () => {
    expect(workflowStatusTable()).toBe('"dbos".workflow_status');
    expect(workflowStatusTable('site_sys')).toBe('"site_sys".workflow_status');
  });

  it('refuses a schema name that is not a plain identifier', () => {
    expect(() => workflowStatusTable('dbos"; drop table x; --')).toThrow('Invalid DBOS system schema name');
  });
});
