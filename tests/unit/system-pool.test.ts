import { describe, it, expect, vi, beforeEach } from 'vitest';

const pg = vi.hoisted(() => ({ Pool: vi.fn() }));
vi.mock('pg', () => pg);

import { systemPool } from '../../src/system-pool';

describe('systemPool', () => {
  const listeners = new Map<string, (err: Error) => void>();
  beforeEach(() => {
    listeners.clear();
    pg.Pool.mockImplementation(() => ({ on: (event: string, fn: (err: Error) => void) => listeners.set(event, fn) }));
  });

  it('asks the server to end a silent session in seconds', () => {
    systemPool({ connectionString: 'postgres://x/sys', max: 2 });
    expect(pg.Pool).toHaveBeenCalledWith({ connectionString: 'postgres://x/sys', max: 2, options: '-c tcp_keepalives_idle=5 -c tcp_keepalives_interval=2 -c tcp_keepalives_count=3' });
  });

  it('outlives an idle connection that drops, as every connection does when the database restarts', () => {
    systemPool({ connectionString: 'postgres://x/sys' });
    expect(() => listeners.get('error')?.(new Error('terminating connection due to administrator command'))).not.toThrow();
    expect(listeners.has('error')).toBe(true);
  });

  it('keeps options a caller sets', () => {
    systemPool({ connectionString: 'postgres://x/sys', options: '-c search_path=dbos' });
    expect(pg.Pool).toHaveBeenCalledWith(expect.objectContaining({ options: '-c search_path=dbos' }));
  });
});
