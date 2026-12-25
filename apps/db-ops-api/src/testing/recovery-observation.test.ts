import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recoveryObservation, safeSqlLabel } from './recovery-observation.js';

const database = `investigation_test_${process.pid}_${'a'.repeat(32)}`;
const PW = 'pass' + 'word';
const SEC = 'sec' + 'ret';
let directory: string;
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); if (directory) rmSync(directory, { force: true, recursive: true }); });

function setup() {
  directory = mkdtempSync(join(tmpdir(), 'recovery-observer-'));
  vi.stubEnv('RECOVERY_OBSERVATION_DIR', directory);
  vi.stubEnv('RECOVERY_OBSERVATION_COMMIT', 'b'.repeat(40));
  return recoveryObservation(database);
}
const events = () => readdirSync(directory).filter(f => f.endsWith('.jsonl')).flatMap(f => readFileSync(join(directory, f), 'utf8').trim().split('\n').map(l => JSON.parse(l)));

describe('qualification SQL observation', () => {
  it('labels operations safely, pairs concurrent calls, and records pending stages', async () => {
    const obs = setup();
    const error = Object.assign(new Error(`${SEC}-error`), { code: 'ER_BAD_FIELD_ERROR' });
    await expect(obs.wrap({ query: vi.fn().mockRejectedValue(error) }).query(`SELECT ${SEC}_column FROM ${SEC}_table WHERE ${PW}=?`, [`${SEC}-value`])).rejects.toBe(error);
    obs.finish();
    const text = JSON.stringify(events());
    expect(text).not.toContain(SEC); expect(text).toContain('ER_BAD_FIELD_ERROR');
    expect(safeSqlLabel('/* sensitive */ SELECT GET_LOCK(?, 10)')).toBe('migration-lock-acquire');
    expect(safeSqlLabel('call sensitive_procedure()')).toBe('other');
    expect(safeSqlLabel({ sql: 'INSERT INTO private_table VALUES (?)' })).toBe('insert');

    const obs2 = setup(); let release!: (v: object) => void; const res = {};
    const raw = { query: vi.fn().mockImplementationOnce(() => new Promise(r => { release = r; })).mockResolvedValueOnce(res), end: vi.fn(), getConnection: vi.fn() };
    raw.getConnection.mockResolvedValue(raw);
    const pool = obs2.wrap(raw), first = pool.query('SELECT 1');
    expect(await pool.query('SELECT 2')).toBe(res);
    expect(await pool.getConnection()).toBe(pool);
    release(res); expect(await first).toBe(res);
    pool.end(); expect(raw.end).toHaveBeenCalledOnce();
    obs2.finish();
    expect(events().filter(e => e.kind === 'sql').map(e => [e.event, e.id])).toEqual([['begin', 1], ['begin', 2], ['end', 2], ['end', 1]]);

    const obs3 = setup();
    void obs3.wrap({ query: (_s: string) => new Promise(() => {}) }).query('SELECT sensitive');
    const failure = new Error('private');
    await expect(obs3.stage('migration-1', async () => { throw failure; })).rejects.toBe(failure);
    obs3.finish();
    expect(events().at(-1).pending).toMatchObject([{ id: 1, label: 'select' }]);
  });

  it('handles write errors, cleanup acknowledgements, disabled state, and API shard stages (#468)', async () => {
    const obsErr = setup(); rmSync(directory, { recursive: true });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true), val = {};
    expect(await obsErr.wrap({ query: async () => val }).query()).toBe(val);
    expect(() => obsErr.finish()).toThrow('could not be written');
    expect(stderr).toHaveBeenCalledWith('RECOVERY_OBSERVATION_WRITE_FAILED\n');

    const obsAck = setup(), waiting = obsAck.beforeCleanup();
    expect(readFileSync(join(directory, `cleanup-${process.pid}`), 'utf8')).toBe(database);
    writeFileSync(join(directory, `cleanup-${process.pid}.ack`), 'captured');
    await waiting; obsAck.finish();

    vi.stubEnv('RECOVERY_OBSERVATION_DIR', '');
    const inert = { query: vi.fn().mockResolvedValue(1) };
    expect(recoveryObservation('anything').wrap(inert)).toBe(inert);
    setup(); expect(() => recoveryObservation('production')).toThrow('identity');

    directory = mkdtempSync(join(tmpdir(), 'api-hook-observer-'));
    vi.stubEnv('RECOVERY_OBSERVATION_DIR', undefined); vi.stubEnv('RECOVERY_OBSERVATION_COMMIT', undefined);
    vi.stubEnv('T12_OUTPUT_DIR', directory); vi.stubEnv('GITHUB_SHA', 'c'.repeat(40));
    const apiObs = recoveryObservation(database); let complete!: (v: number) => void;
    const pending = apiObs.stage('migration-1', () => apiObs.wrap({ query: vi.fn(() => new Promise<number>(r => { complete = r; })) }).query());
    apiObs.finish();
    const recorded = readFileSync(join(directory, 'recovery-observation', `hook-${process.pid}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(recorded[0]).toMatchObject({ event: 'begin', kind: 'stage', label: 'migration-1', commit: 'c'.repeat(40) });
    expect(recorded.at(-1).pending).toMatchObject([{ label: 'migration-1' }, { label: 'other' }]);
    await apiObs.beforeCleanup();
    expect(readdirSync(join(directory, 'recovery-observation'))).toEqual([`hook-${process.pid}.jsonl`]);
    complete(7); expect(await pending).toBe(7);

    vi.stubEnv('T12_OUTPUT_DIR', undefined);
    const noop = { query: vi.fn() }, off = recoveryObservation('not-a-qualification-database');
    expect(off.wrap(noop)).toBe(noop); await off.beforeCleanup(); off.finish();
  });
});
