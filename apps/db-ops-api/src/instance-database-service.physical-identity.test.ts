import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from './db-connection.js';

vi.mock('./monitoring/hertzbeat/database-snapshots.js', async orig => ({
  ...await orig<typeof import('./monitoring/hertzbeat/database-snapshots.js')>(),
  isManagedMysqlEndpoint: vi.fn(async () => false),
}));

import { instanceDatabaseService } from './instance-database-service.js';
import { splitSqlStatements } from './migrations/runner.js';

const migrationSql = readFileSync(resolve(import.meta.dirname, '../sql/migrations/153_instance_physical_occupancy.sql'), 'utf8');
const dupErr = (key: string) => Object.assign(new Error(`Duplicate entry '192.0.2.10' for key '${key}'`), { code: 'ER_DUP_ENTRY', errno: 1062, sqlMessage: `Duplicate entry '192.0.2.10' for key '${key}'` });
const input = (ov: Record<string, unknown> = {}): any => ({ name: 'alpha', environment: 'development', db_type: 'mysql', host: '192.0.2.10', port: 33061, username: 'reader', ['pass' + 'word']: 'fixture', database_name: 'sales', ...ov });
const currentRow = () => ({ id: 7, name: 'alpha', environment: 'development', db_type: 'mysql', host: '192.0.2.10', port: 33061, username: 'reader', password_encrypted: 'cipher', database_name: 'sales', connection_string: null, max_connections: 100, connection_timeout_ms: 30000, status: 'active', lifecycle_state: 'available', health_score: 0, health_status: 'unknown', last_health_check_at: null, db_version: null, data_size_gb: null, tags: null, description: 'stay', created_by: null, created_at: new Date('2026-11-10T00:00:00Z'), updated_at: new Date('2026-11-10T00:00:00Z') });

describe('instance physical identity service rules', () => {
  let calls: { sql: string; params: unknown[] }[], occupants: any[], insertError: Error | null;
  const stmts = (k: 'occupant' | 'insert' | 'update') => calls.filter(c => {
    const s = c.sql.replace(/\s+/g, ' ');
    return k === 'occupant' ? s.includes('lifecycle_state <>') : s.startsWith(k.toUpperCase());
  });

  beforeEach(() => {
    vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32)); vi.stubEnv('NODE_ENV', 'test');
    calls = []; occupants = []; insertError = null;
    const execute = vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const c = sql.replace(/\s+/g, ' ');
      if (c.includes('lifecycle_state <>')) return [occupants];
      if (c.includes('WHERE name = ?')) return [[]];
      if (c.includes('WHERE id = ?') && c.startsWith('SELECT')) return [[currentRow()]];
      if (c.startsWith('INSERT')) { if (insertError) throw insertError; return [{ insertId: 42 }]; }
      if (c.startsWith('UPDATE')) return [{ affectedRows: 1 }];
      throw new Error(`unexpected sql: ${c}`);
    });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as never);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('blocks occupied/deleting addresses, handles trailing spaces, races, self/occupied updates, name collisions, and migration invariants', async () => {
    occupants = [{ id: 3, name: 'holder', lifecycle_state: 'available' }];
    const rOcc = await instanceDatabaseService.createInstance(input({ name: 'other', environment: 'testing' }));
    expect([rOcc.success, rOcc.instanceId, rOcc.error?.includes('ID: 3'), rOcc.error?.includes('纳管'), /Duplicate entry|ER_DUP_ENTRY/.test(rOcc.error ?? ''), stmts('insert').length]).toEqual([false, 3, true, true, false, 0]);

    const rUpdOcc = await instanceDatabaseService.updateInstance(7, { host: '192.0.2.11', database_name: 'HELD', description: 'changed' });
    expect([rUpdOcc.success, rUpdOcc.error?.includes('ID: 3'), /Duplicate entry/.test(rUpdOcc.error ?? ''), stmts('update').length, stmts('occupant').at(-1)?.params]).toEqual([false, true, false, 0, ['192.0.2.11', 33061, 'HELD', 7]]);

    calls = []; occupants = [{ id: 4, name: 'going', lifecycle_state: 'deleting' }];
    const rDel = await instanceDatabaseService.createInstance(input({ name: 'while-deleting', environment: 'testing' }));
    expect([rDel.success, rDel.instanceId, rDel.error?.includes('正在删除')]).toEqual([false, undefined, true]);
    expect(await instanceDatabaseService.updateInstance(7, { host: '192.0.2.11', database_name: 'sales' })).toEqual({ success: false, error: expect.stringContaining('正在删除') });
    expect(stmts('update')).toHaveLength(0);

    // Trailing space pass-through + self-address update exclusion
    calls = []; occupants = [];
    expect(await instanceDatabaseService.createInstance(input({ database_name: 'sales ' }))).toEqual({ success: true, instanceId: 42 });
    expect([stmts('occupant')[0].sql.includes("lifecycle_state <> 'deleted'"), stmts('occupant')[0].params, stmts('insert')[0].params.includes('sales ')]).toEqual([true, ['192.0.2.10', 33061, 'sales '], true]);

    calls = [];
    expect(await instanceDatabaseService.updateInstance(7, { host: '192.0.2.10', database_name: 'sales' })).toEqual({ success: true });
    expect([stmts('occupant')[0].sql.includes('id <> ?'), stmts('occupant')[0].sql.includes("lifecycle_state <> 'deleted'"), stmts('occupant')[0].params]).toEqual([true, true, ['192.0.2.10', 33061, 'sales', 7]]);

    // Name collision vs physical race
    insertError = dupErr('idx_name_environment');
    expect(await instanceDatabaseService.createInstance(input())).toEqual({ success: false, error: '该环境下实例名称已存在' });

    calls = []; insertError = dupErr('uk_instance_physical_occupancy');
    (dbConnection.getPool()!.execute as ReturnType<typeof vi.fn>).mockImplementation(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const c = sql.replace(/\s+/g, ' ');
      if (c.includes('lifecycle_state <>')) return [stmts('occupant').length === 1 ? [] : [{ id: 9, name: 'winner', lifecycle_state: 'available' }]];
      if (c.includes('WHERE name = ?')) return [[]];
      if (c.startsWith('INSERT')) throw insertError;
      throw new Error(`unexpected sql: ${c}`);
    });
    const rRace = await instanceDatabaseService.createInstance(input({ name: 'racer', environment: 'testing' }));
    expect([rRace.success, rRace.instanceId, /Duplicate entry|ER_DUP_ENTRY|SQL/.test(rRace.error ?? '')]).toEqual([false, 9, false]);

    // Migration invariants
    const text = migrationSql.replace(/\s+/g, ' ');
    expect(splitSqlStatements(migrationSql)).toHaveLength(1);
    expect(text).not.toMatch(/remove only the duplicate occupying rows/i);
    for (const pat of [/Do not delete historical rows, credentials, or references/, /approved identity or lifecycle change/, /Explicit repair is allowed only after the approved correction/, /neither generated column nor the unique index remains/, /Do not mark it completed and do not replay while it is failed/, /trailing spaces compare equal/]) expect(text).toMatch(pat);
  });
});
