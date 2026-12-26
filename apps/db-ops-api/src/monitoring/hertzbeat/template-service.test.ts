import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import { InventoryActionError } from './inventory-service.js';
import {
  HertzBeatTemplateService,
  applyTemplateEdits,
  computeBoundedTemplateDiff,
  hashTemplateYaml,
  validateHertzBeatTemplateContract,
} from './template-service.js';

const here = dirname(fileURLToPath(import.meta.url));
const defineDir = resolve(here, '../../../../../deploy/hertzbeat/define');

const VERSIONED_APPS = [
  'mysql', 'postgresql', 'oracle', 'dm', 'linux', 'ubuntu', 'centos', 'huawei_switch',
] as const;

const adminActor: ActorContext = {
  userId: 7,
  username: 'ops-admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'tpl-svc-test',
};

function makeInMemorySystemConfigPool() {
  const store = new Map<string, string>();
  const execute = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith('SELECT config_value FROM system_config')) {
      const key = String(values[0]);
      const val = store.get(key);
      return [val !== undefined ? [{ config_value: val }] : [], []];
    }
    if (sql.includes('INSERT INTO system_config')) {
      store.set(String(values[0]), String(values[1]));
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('DELETE FROM system_config')) {
      store.delete(String(values[0]));
      return [{ affectedRows: 1 }, []];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { pool: { execute } as any, store };
}

describe('HertzBeat template contract & snapshot rollback service (Phase 4)', () => {
  it.each(VERSIONED_APPS)('accepts real versioned repo template app-%s.yml', (app) => {
    const raw = readFileSync(resolve(defineDir, `app-${app}.yml`), 'utf8');
    const result = validateHertzBeatTemplateContract(app, raw);
    expect(result.valid, result.errors.join('; ')).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.metricGroups.length).toBeGreaterThan(0);
  });

  it('blocks Tier 1 contract violations: missing DB internal group, hardcoded secret, and app mismatch', () => {
    const mysqlRaw = readFileSync(resolve(defineDir, 'app-mysql.yml'), 'utf8');

    const appMismatch = validateHertzBeatTemplateContract('postgresql', mysqlRaw);
    expect(appMismatch.valid).toBe(false);
    expect(appMismatch.errors.some((e) => e.includes('TEMPLATE_APP_MISMATCH'))).toBe(true);

    const missingDbSize = mysqlRaw.replace('name: database_size', 'name: database_size_renamed');
    const missingRes = validateHertzBeatTemplateContract('mysql', missingDbSize);
    expect(missingRes.valid).toBe(false);
    expect(missingRes.errors).toContain('TIER1_DB_INTERNAL_GROUP_MISSING:database_size');

    const hardcodedSecret = mysqlRaw.replace('password: ^_^password^_^', 'password: literal-secret-123');
    const secretRes = validateHertzBeatTemplateContract('mysql', hardcodedSecret);
    expect(secretRes.valid).toBe(false);
    expect(secretRes.errors.some((e) => e.startsWith('TEMPLATE_LITERAL_SECRET_DENIED'))).toBe(true);

    // B4 adversarial checks: numeric secret, proxyPassword, params[].defaultValue, hardcoded target host, protocol switch.
    const numericSecret = mysqlRaw.replace('password: ^_^password^_^', 'password: 123456');
    expect(validateHertzBeatTemplateContract('mysql', numericSecret).valid).toBe(false);

    const linuxRaw = readFileSync(resolve(defineDir, 'app-linux.yml'), 'utf8');
    const proxySecret = linuxRaw.replace('proxyPassword: ^_^proxyPassword^_^', 'proxyPassword: leaked-proxy-pass');
    expect(validateHertzBeatTemplateContract('linux', proxySecret).valid).toBe(false);

    const paramDefaultSecret = mysqlRaw.replace(
      '  - field: password\n',
      '  - field: password\n    defaultValue: hardcoded-default\n',
    );
    expect(validateHertzBeatTemplateContract('mysql', paramDefaultSecret).valid).toBe(false);

    const exfilHost = mysqlRaw.replace('host: ^_^host^_^', 'host: attacker.internal');
    const exfilRes = validateHertzBeatTemplateContract('mysql', exfilHost);
    expect(exfilRes.valid).toBe(false);
    expect(exfilRes.errors.some((e) => e.startsWith('TIER1_LITERAL_TARGET_ENDPOINT_DENIED'))).toBe(true);

    const exfilTunnelHost = mysqlRaw.replace('host: ^_^sshHost^_^', 'host: attacker-tunnel.internal');
    const exfilTunnelRes = validateHertzBeatTemplateContract('mysql', exfilTunnelHost);
    expect(exfilTunnelRes.valid).toBe(false);
    expect(exfilTunnelRes.errors.some((e) => e.includes('sshTunnel.host'))).toBe(true);

    const protoSwitch = mysqlRaw.replace(/(\n\s+protocol:\s+)jdbc(\n\s+jdbc:)/, '$1http$2');
    const protoRes = validateHertzBeatTemplateContract('mysql', protoSwitch);
    expect(protoRes.valid).toBe(false);
    expect(protoRes.errors.some((e) => e.startsWith('TIER1_PROTOCOL_MISMATCH'))).toBe(true);

    // B5 adversarial YAML checks: Java SnakeYAML tags, aliases, merge keys.
    const javaTagYaml = `app: custom_app\ncategory: service\nparams:\n  - field: host\nmetrics:\n  - name: m1\n    priority: 0\n    protocol: http\n    fields:\n      - field: ok\n    evil: !!javax.script.ScriptEngineManager [foo]\n`;
    expect(validateHertzBeatTemplateContract('custom_app', javaTagYaml).valid).toBe(false);

    const aliasYaml = `app: custom_app\ncategory: service\nparams:\n  - field: host\nbase: &b\n  field: ok\nmetrics:\n  - name: m1\n    priority: 0\n    protocol: http\n    fields:\n      - *b\n`;
    expect(validateHertzBeatTemplateContract('custom_app', aliasYaml).valid).toBe(false);

    const mergeYaml = `app: custom_app\ncategory: service\nparams:\n  - field: host\nmetrics:\n  - name: m1\n    priority: 0\n    protocol: http\n    <<:\n      extra: 1\n    fields:\n      - field: ok\n`;
    expect(validateHertzBeatTemplateContract('custom_app', mergeYaml).valid).toBe(false);
  });

  it('previews diff, enforces hash & optimistic lock, auto-backs up, clears cache, and rolls back cleanly', async () => {
    const originalYaml = readFileSync(resolve(defineDir, 'app-dm.yml'), 'utf8');
    const modifiedYaml = `${originalYaml}\n# phase4-test-tuning-comment\n`;
    let remoteYaml = originalYaml;

    const readCache = { clear: vi.fn() };
    const client = {
      getAppDefineYml: vi.fn(async () => ({ kind: 'found' as const, data: remoteYaml })),
      applyAppDefineYml: vi.fn(async (next: string) => {
        remoteYaml = next;
        return { kind: 'found' as const, data: true as const };
      }),
      listMonitorsByApp: vi.fn(async () => ({
        kind: 'found' as const,
        data: [{ id: 1, app: 'dm', name: 'dm-1' }, { id: 2, app: 'dm', name: 'dm-2' }],
      })),
    };
    const { pool } = makeInMemorySystemConfigPool();
    const logConfigChange = vi.fn().mockResolvedValue(undefined);
    const service = new HertzBeatTemplateService({
      resolveRuntime: async () => ({ sourceId: 'hb-main', client, readCache } as any),
      poolProvider: () => pool,
      logConfigChange,
      now: () => 1_700_000_000_000,
    });

    const preview = await service.previewTemplateChange('dm', modifiedYaml);
    expect(preview).toMatchObject({
      valid: true,
      affectedMonitorCount: 2,
      currentHash: hashTemplateYaml(originalYaml),
      proposedHash: hashTemplateYaml(modifiedYaml),
    });
    expect(preview.diff.changed).toBe(true);
    expect(preview.diff.addedLines).toBeGreaterThanOrEqual(1);

    // getTemplate(includeYaml=true) preserves valid ^_^password^_^ placeholders intact while redacting any literal secret.
    const fetched = await service.getTemplate('dm', { includeYaml: true, offsetLine: 1, maxLines: 200 });
    expect(fetched.yamlSlice?.content).toContain('password: ^_^password^_^');
    expect(fetched.yamlSlice?.content).not.toContain('[REDACTED]');

    // Rejects mismatched expectedYamlHash before touching HertzBeat.
    await expect(service.applyTemplate(adminActor, {
      app: 'dm',
      yaml: modifiedYaml,
      expectedYamlHash: '0'.repeat(64),
    })).rejects.toThrow(InventoryActionError);
    expect(client.applyAppDefineYml).not.toHaveBeenCalled();

    // Applies cleanly with auto-snapshot + cache clear + audit log.
    const applied = await service.applyTemplate(adminActor, {
      app: 'dm',
      yaml: modifiedYaml,
      expectedYamlHash: preview.proposedHash,
      expectedCurrentHash: preview.currentHash,
      note: 'tune dm comment',
    });
    expect(applied).toMatchObject({
      applied: true,
      app: 'dm',
      previousHash: preview.currentHash,
      newHash: preview.proposedHash,
      affectedMonitorCount: 2,
      cacheCleared: true,
    });
    expect(remoteYaml).toBe(modifiedYaml);
    expect(readCache.clear).toHaveBeenCalledTimes(1);
    expect(logConfigChange).toHaveBeenCalledTimes(1);

    // Roll back to snapshot restores original YAML verbatim.
    const rolled = await service.rollbackTemplate(adminActor, {
      app: 'dm',
      snapshotId: applied.snapshotId,
    });
    expect(rolled).toMatchObject({
      rolledBack: true,
      app: 'dm',
      restoredSnapshotId: applied.snapshotId,
      restoredHash: preview.currentHash,
      cacheCleared: true,
    });
    expect(remoteYaml).toBe(originalYaml);
    expect(readCache.clear).toHaveBeenCalledTimes(2);
    expect(logConfigChange).toHaveBeenCalledTimes(2);
  });

  it('computes bounded diff accurately', () => {
    const diff = computeBoundedTemplateDiff('a\nb\nc', 'a\nb2\nc\nd', 10);
    expect(diff.changed).toBe(true);
    expect(diff.addedLines).toBe(2);
    expect(diff.removedLines).toBe(1);
    expect(diff.preview).toContain('-2: b');
    expect(diff.preview).toContain('+2: b2');
  });

  it('keeps snapshot config_key <= 100 chars for 64-char app names, protects rollback target snapshot from eviction, and verifies snapshot hash', async () => {
    const longApp = 'a'.repeat(64);
    const yamlV1 = `app: ${longApp}\ncategory: service\nparams:\n  - field: host\nmetrics:\n  - name: basic\n    priority: 0\n    protocol: http\n    fields:\n      - field: ok\n`;
    let remote = yamlV1;
    const { pool, store } = makeInMemorySystemConfigPool();
    let tick = 1_700_000_000_000;
    let failNextApply = false;
    const client = {
      getAppDefineYml: vi.fn(async () => ({ kind: 'found' as const, data: remote })),
      applyAppDefineYml: vi.fn(async (next: string) => {
        if (failNextApply) return { kind: 'upstream_unavailable' as const, reason: 'HTTP_502' };
        remote = next;
        return { kind: 'found' as const, data: true as const };
      }),
      listMonitorsByApp: vi.fn(async () => ({ kind: 'found' as const, data: [] })),
    };
    const service = new HertzBeatTemplateService({
      resolveRuntime: async () => ({ sourceId: 'hb-main', client, readCache: { clear: vi.fn() } } as any),
      poolProvider: () => pool,
      logConfigChange: vi.fn().mockResolvedValue(undefined),
      now: () => (tick += 1000),
    });

    const snapshotIds: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const nextYaml = `${yamlV1}# rev-${i}\n`;
      const res = await service.applyTemplate(adminActor, {
        app: longApp, yaml: nextYaml, expectedYamlHash: hashTemplateYaml(nextYaml),
      });
      snapshotIds.push(res.snapshotId);
    }
    for (const key of store.keys()) {
      expect(key.length, `key length <= 100: ${key}`).toBeLessThanOrEqual(100);
    }

    // Attempt rollback to the 10th (oldest) snapshot when HertzBeat PUT fails: target snapshot MUST survive!
    const oldestId = snapshotIds[0]!;
    failNextApply = true;
    await expect(service.rollbackTemplate(adminActor, { app: longApp, snapshotId: oldestId })).rejects.toThrow(InventoryActionError);
    expect(store.has(`hertzbeat.tpl_snap.${oldestId}`)).toBe(true);

    // Retry rollback after HertzBeat recovers -> succeeds and restores yamlV1.
    failNextApply = false;
    const rolled = await service.rollbackTemplate(adminActor, { app: longApp, snapshotId: oldestId });
    expect(rolled.rolledBack).toBe(true);
    expect(remote).toBe(yamlV1);

    // Tampered snapshot hash fails closed with TEMPLATE_SNAPSHOT_CORRUPTED.
    const rawSnap = JSON.parse(store.get(`hertzbeat.tpl_snap.${oldestId}`)!);
    rawSnap.yamlHash = 'f'.repeat(64);
    store.set(`hertzbeat.tpl_snap.${oldestId}`, JSON.stringify(rawSnap));
    await expect(service.rollbackTemplate(adminActor, { app: longApp, snapshotId: oldestId })).rejects.toMatchObject({
      code: 'TEMPLATE_SNAPSHOT_CORRUPTED',
    });
  });

  it('supports fail-closed incremental edits for preview and apply while enforcing secret, ambiguity, drift, and hash guards', async () => {
    const validMysqlYaml = readFileSync(resolve(defineDir, 'app-mysql.yml'), 'utf8');
    let remote = validMysqlYaml;
    const { pool } = makeInMemorySystemConfigPool();
    const client = {
      getAppDefineYml: vi.fn(async () => ({ kind: 'found' as const, data: remote })),
      applyAppDefineYml: vi.fn(async (next: string) => { remote = next; return { kind: 'found' as const, data: true as const }; }),
      listMonitorsByApp: vi.fn(async () => ({ kind: 'found' as const, data: [{ id: 101 }] })),
    };
    const service = new HertzBeatTemplateService({
      resolveRuntime: async () => ({ sourceId: 'hb-main', client, readCache: { clear: vi.fn() } } as any),
      poolProvider: () => pool,
      logConfigChange: vi.fn().mockResolvedValue(undefined),
    });

    // Missing or ambiguous targets fail closed
    expect(() => applyTemplateEdits('a: 1\nb: 1\n', [{ target: 'missing', replacement: 'x' }])).toThrowError(InventoryActionError);
    expect(() => applyTemplateEdits('x: 1\nx: 1\n', [{ target: 'x: 1', replacement: 'x: 2' }])).toThrowError(InventoryActionError);

    // Preview with edits on real 46 KB app-mysql.yml returns exact diff and proposedHash without writing
    const currentHash = hashTemplateYaml(validMysqlYaml);
    const edit = {
      target: 'category: db\n# The monitoring type eg: linux windows tomcat mysql aws...\napp: mysql\n',
      replacement: '# slide-preview-check\ncategory: db\n# The monitoring type eg: linux windows tomcat mysql aws...\napp: mysql\n',
    };
    const preview = await service.previewTemplateEdits('mysql', [edit], currentHash);
    expect(preview.valid).toBe(true);
    expect(preview.currentHash).toBe(currentHash);
    expect(preview.diff).toMatchObject({ changed: true, addedLines: 1, removedLines: 0 });
    expect(preview.affectedMonitorCount).toBe(1);
    expect(client.applyAppDefineYml).not.toHaveBeenCalled();

    // Plaintext secret introduced via edits is rejected by contract guard
    const secretPreview = await service.previewTemplateEdits('mysql', [{
      target: edit.target,
      replacement: `${edit.target}password: leaked-plaintext\n`,
    }]);
    expect(secretPreview.valid).toBe(false);
    expect(secretPreview.errors.some((e) => e.startsWith('TEMPLATE_LITERAL_SECRET_DENIED'))).toBe(true);

    // Concurrent drift fails closed with 409 for both edits and full-yaml preview
    await expect(service.previewTemplateEdits('mysql', [edit], '0'.repeat(64)))
      .rejects.toMatchObject({ code: 'TEMPLATE_CONCURRENT_MODIFICATION' });
    await expect(service.previewTemplateChange('mysql', validMysqlYaml, '0'.repeat(64)))
      .rejects.toMatchObject({ code: 'TEMPLATE_CONCURRENT_MODIFICATION' });
    await expect(service.applyTemplate(adminActor, {
      app: 'mysql',
      yaml: validMysqlYaml,
      edits: 'bad' as any,
      expectedYamlHash: currentHash,
    })).rejects.toMatchObject({ code: 'TEMPLATE_INPUT_AMBIGUOUS' });

    // Apply with edits verifies expectedYamlHash and updates remote cleanly
    await expect(service.applyTemplate(adminActor, {
      app: 'mysql',
      edits: [edit],
      expectedYamlHash: 'f'.repeat(64),
    })).rejects.toMatchObject({ code: 'TEMPLATE_HASH_MISMATCH' });

    const applied = await service.applyTemplate(adminActor, {
      app: 'mysql',
      edits: [edit],
      expectedYamlHash: preview.proposedHash,
      expectedCurrentHash: currentHash,
    });
    expect(applied.applied).toBe(true);
    expect(applied.newHash).toBe(preview.proposedHash);
    expect(remote).toContain('# slide-preview-check\ncategory: db\n');
  });
});
