import { afterEach, expect, it, vi } from 'vitest';
import { databaseService } from './database-service.js';

const connections = (databaseService as any).connections as Map<number, unknown>;
const id = 997;
afterEach(() => connections.delete(id));

it('reports a known but unavailable structure source distinctly from a failed read', async () => {
  const query = vi.fn().mockRejectedValueOnce(Object.assign(new Error('private source detail'), { code: '42501' }));
  const issue = vi.fn();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    connections.set(id, { id, connected: true, db_type: 'postgresql', pgClient: { query } });
    expect(await databaseService.getSchemaObjects(id, issue)).toBeNull();
    expect(issue).toHaveBeenCalledWith('source-forbidden');
    expect(JSON.stringify(log.mock.calls)).not.toContain('private source detail');
    connections.set(id, { id, connected: true, db_type: 'postgresql', pgClient: null });
    expect(await databaseService.getSchemaObjects(id, issue)).toBeNull();
    expect(issue).toHaveBeenLastCalledWith('source-unavailable');
  } finally {
    log.mockRestore();
  }
});
