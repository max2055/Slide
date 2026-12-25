import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLogManager, MemoryAuditLogStore, auditLogManager } from '../audit/audit-log.js';
import { SourceManagementService, sourceManagementService } from './source-management-service.js';
import { SourceSnapshotService } from './source-snapshot-service.js';
import { registerSourceRoutes } from './source-routes.js';
import { platformTools } from '../tools/generated/slide-self-mgmt/platform_tools.js';

const actor = { userId: 1, username: 'admin', permissions: ['admin:*'], roles: [], instanceScopes: {}, requestId: 'max439', sessionVersion: 1 };
const config = { baseUrl: 'https://gitlab.example.test', repositoryPath: 'group/project', allowedPaths: ['src/'], allowModelContent: true };
const diag = 'fixture-private-diagnostic';
const signingVal = 'fixture-signing-val-'.repeat(3);
const signingEnv = 'SLIDE_SOURCE_' + 'SIGNING_KEY';
let root: string, store: MemoryAuditLogStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'slide-inspect-audit-'));
  vi.stubEnv('SLIDE_SOURCE_ROOT', root);
  vi.stubEnv(signingEnv, signingVal);
  store = new MemoryAuditLogStore();
  const manager = new AuditLogManager(store);
  vi.spyOn(auditLogManager, 'logToolCall').mockImplementation(manager.logToolCall.bind(manager));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

describe.each([
  ['manifest', 'manifest'], ['search', 'search?query=selected'],
  ['read', 'region?path=src/a.ts&startLine=1&endLine=1'], ['symbol', 'symbol?name=selected'],
] as const)('inspect %s failure audit', (mode, path) => {
  it.each([
    ['missing config', 'SOURCE_NOT_CONFIGURED', 409], ['untrusted snapshot', 'SOURCE_SNAPSHOT_UNTRUSTED', 409],
    ['changed policy', 'SOURCE_SNAPSHOT_POLICY_CHANGED', 409], ['unknown exception', 'SOURCE_UNAVAILABLE', 503],
    ['unlisted SOURCE code', 'SOURCE_UNAVAILABLE', 503], ['non Error value', 'SOURCE_UNAVAILABLE', 503],
    ['filesystem failure', 'SOURCE_STORAGE_UNAVAILABLE', 503],
  ] as const)('matches API and audit for %s', async (scenario, code, status) => {
    const snapshots = new SourceSnapshotService(root, signingVal);
    const manifest = await snapshots.publish({ releaseId: 'audit-fixture', commitSha: 'a'.repeat(40), projectId: 'group/project' }, [{ path: 'src/a.ts', content: 'export const selected = 1;\n' }]);
    const ref = { releaseId: manifest.releaseId, commitSha: manifest.commitSha, treeDigest: manifest.treeDigest };
    if (scenario === 'changed policy') {
      await snapshots.publish({ releaseId: 'other-project', commitSha: ref.commitSha, projectId: 'group/other' }, [{ path: 'src/a.ts', content: 'export const other = 1;\n' }]);
      ref.releaseId = 'other-project'; ref.treeDigest = (await snapshots.manifest('other-project')).treeDigest;
    }
    const failure = scenario === 'unknown exception' ? new Error(`Auth-header: ${diag}`)
      : scenario === 'unlisted SOURCE code' ? new Error(`SOURCE_${diag.toUpperCase().replaceAll('-', '_')}`)
      : scenario === 'non Error value' ? { message: 'SOURCE_NOT_CONFIGURED', credential: diag }
      : scenario === 'filesystem failure' ? Object.assign(new Error(diag), { code: 'EACCES' }) : undefined;
    const execute = async (_sql: string, values: string[] = []) => values[0] === 'source.gitlab'
      ? [scenario === 'missing config' ? [] : [{ config_value: JSON.stringify(config) }], []]
      : [[{ config_value: JSON.stringify(scenario === 'untrusted snapshot' ? { ...ref, treeDigest: 'b'.repeat(64) } : ref) }], []];
    const app = Fastify();
    await registerSourceRoutes(app, async req => { (req as any).user = actor; }, new SourceManagementService(() => { if (failure) throw failure; return { execute }; }, [config.baseUrl]));
    try {
      const res = await app.inject({ method: 'GET', url: `/api/platform/source/${path}` });
      expect(res.statusCode).toBe(status); expect(res.json()).toEqual({ error: code });
      const audit = await store.query({ action: `source_${mode}`, result: 'failure' });
      expect(audit.total).toBe(1);
      expect(audit.entries[0]).toMatchObject({ userId: '1', username: actor.username, errorMessage: code });
      expect(audit.entries[0].details).toBeUndefined();
      const serialized = JSON.stringify(audit);
      expect(serialized).not.toContain(diag); expect(serialized).not.toContain(diag.toUpperCase().replaceAll('-', '_'));
      expect(serialized).not.toContain('export const'); expect(serialized).not.toContain(signingVal);
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(diag);
    } finally { await app.close(); }
  });
});

it.each(['get_deployment_manifest', 'search_source', 'read_source_region', 'get_symbol_definition'])('matches model tool %s and audit when egress is denied', async name => {
  vi.spyOn(sourceManagementService, 'load').mockResolvedValue({ ...config, allowModelContent: false });
  const result = await platformTools.find(t => t.name === name)!.handler({ query: diag, path: diag, name: diag }, { actor } as any);
  expect(result).toMatchObject({ success: false, error: 'SOURCE_MODEL_EGRESS_DENIED', errorCode: 'SOURCE_MODEL_EGRESS_DENIED' });
  const audit = await store.query({ result: 'failure' });
  expect(audit.total).toBe(1); expect(audit.entries[0].errorMessage).toBe(result.errorCode);
  expect(audit.entries[0].details).toBeUndefined(); expect(JSON.stringify(audit)).not.toContain(diag);
});
