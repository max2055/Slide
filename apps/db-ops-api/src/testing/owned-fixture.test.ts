import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OWNED_FIXTURE_FORMAT, createOwnedDatabase, dropOwnedDatabase, generateRunNonce, ownedDatabaseName } from './owned-fixture.js';

const NONCE = 'abcdef0123456789';

function fakeServer(opts: { schemas?: string[]; serverUuid?: string; port?: number; createFails?: boolean; dropLeavesSchema?: boolean } = {}) {
  const schemas = new Set(opts.schemas ?? []), statements: string[] = [];
  const server = { server_uuid: opts.serverUuid ?? 'uuid-run-1', hostname: 'fixture-host', port: opts.port ?? 13361 };
  return {
    schemas, statements,
    async query(sql: string, values: unknown[] = []): Promise<[unknown, unknown]> {
      const key = sql.replace(/\s+/g, ' ').trim(); statements.push(key);
      if (/^SELECT @@server_uuid/.test(key)) return [[server], []];
      if (/^SELECT SCHEMA_NAME/.test(key)) return [schemas.has(String(values[0])) ? [{ name: values[0] }] : [], []];
      if (/^CREATE DATABASE/.test(key)) { if (opts.createFails) throw new Error('fixture create failed'); schemas.add(key.match(/`([^`]+)`/)![1]); return [{}, []]; }
      if (/^DROP DATABASE/.test(key)) { if (!opts.dropLeavesSchema) schemas.delete(key.match(/`([^`]+)`/)![1]); return [{}, []]; }
      throw new Error(`unexpected SQL: ${key}`);
    },
  };
}

let dir: string | null = null;
const handleDir = () => dir ??= mkdtempSync(join(process.cwd(), '.max238-handles-test-'));
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = null; });

describe('owned disposable database', () => {
  it('derives run-random nonce names and validates inputs', () => {
    expect(ownedDatabaseName(NONCE, 'first')).toBe(`max238_first_${NONCE}`);
    expect(generateRunNonce()).toMatch(/^[a-z0-9]{16}$/);
    expect(() => ownedDatabaseName('123', 'first')).toThrow(/run-random nonce/);
    expect(() => ownedDatabaseName(NONCE, 'First-Purpose')).toThrow(/purpose/);
  });

  it('records handle before creating, refuses nonce reuse, and drops only the exact schema', async () => {
    const server = fakeServer();
    const owned = await createOwnedDatabase(server, { nonce: NONCE, purpose: 'first', handleDir: handleDir() });
    expect(server.statements[0]).toMatch(/^SELECT @@server_uuid/);
    expect(server.statements.some(s => /^DROP/.test(s))).toBe(false);
    expect(JSON.parse(readFileSync(owned.handlePath, 'utf8'))).toMatchObject({ format: OWNED_FIXTURE_FORMAT, nonce: NONCE, purpose: 'first', database: owned.database, state: 'created', server: { server_uuid: 'uuid-run-1', port: 13361 } });
    await expect(createOwnedDatabase(server, { nonce: NONCE, purpose: 'first', handleDir: handleDir() })).rejects.toThrow(/already recorded/);
    await owned.drop();
    expect(server.schemas.has(owned.database)).toBe(false);
    expect(existsSync(owned.handlePath)).toBe(false);
  });

  it('refuses cross-server drop, unverified drop, and planned handles', async () => {
    const home = fakeServer();
    const owned = await createOwnedDatabase(home, { nonce: NONCE, purpose: 'first', handleDir: handleDir() });
    const neighbour = fakeServer({ serverUuid: 'uuid-neighbour', schemas: [owned.database] });
    await expect(dropOwnedDatabase(neighbour, { nonce: NONCE, purpose: 'first', handleDir: handleDir() })).rejects.toThrow(/does not describe this run on this server/);
    expect(neighbour.schemas.has(owned.database)).toBe(true); expect(existsSync(owned.handlePath)).toBe(true);

    const raw = JSON.parse(readFileSync(owned.handlePath, 'utf8'));
    writeFileSync(owned.handlePath, JSON.stringify({ ...raw, state: 'planned' }));
    await expect(owned.drop()).rejects.toThrow(/state is planned/);
    expect(existsSync(owned.handlePath)).toBe(true);
    writeFileSync(owned.handlePath, JSON.stringify({ ...raw, state: 'created' }));
    await owned.drop();

    const sticky = fakeServer({ dropLeavesSchema: true });
    const owned2 = await createOwnedDatabase(sticky, { nonce: NONCE, purpose: 'first', handleDir: handleDir() });
    await expect(owned2.drop()).rejects.toThrow(/FAILED to verify removal/);
    expect(existsSync(owned2.handlePath)).toBe(true);
  });
});
