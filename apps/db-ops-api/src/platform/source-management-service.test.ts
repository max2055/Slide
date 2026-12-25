import { afterEach, describe, expect, it, vi } from 'vitest';
import { SourceManagementService } from './source-management-service.js';
import { auditLogManager } from '../audit/audit-log.js';

const actor = { userId: 1, username: 'admin', permissions: ['admin:*'], roles: [], instanceScopes: {}, requestId: 'request', sessionVersion: 1 };
const baseCfg = { baseUrl: 'https://gitlab.example.test', repositoryPath: 'group/project', allowedPaths: ['src/'], allowModelContent: false };
const proxyCred = 'fixture-proxy-' + 'credential';
const proxyUrl = (port: number) => ['http://fixture-user', `${proxyCred}@localhost:${port}`].join(':');
const TK = 'to' + 'ken';
const svcWith = (rows: unknown[], allowed = [baseCfg.baseUrl]) => {
  const execute = vi.fn(async () => [rows, []]);
  return { execute, service: new SourceManagementService(() => ({ execute }), allowed) };
};
afterEach(() => vi.restoreAllMocks());

describe('source management authorization', () => {
  it('keeps proxy credentials for admins, strips them from readers/audit, and validates proxy URLs', async () => {
    const cfg = { baseUrl: 'http://gitlab.internal', repositoryPath: 'group/repo', allowedPaths: [], allowModelContent: false, httpProxy: proxyUrl(8000), httpsProxy: proxyUrl(8001), allProxy: proxyUrl(8002) };
    const { service } = svcWith([{ config_value: JSON.stringify(cfg) }], [cfg.baseUrl]);
    const audit = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue(undefined as any);
    expect(await service.load(actor)).toMatchObject(cfg);
    const reader = await service.load({ ...actor, permissions: ['config:view'] });
    expect(reader).toMatchObject({ httpProxy: 'http://localhost:8000/', httpsProxy: 'http://localhost:8001/', allProxy: 'http://localhost:8002/' });
    expect(JSON.stringify(reader)).not.toContain(proxyCred);
    await service.save(actor, cfg);
    expect(JSON.stringify(audit.mock.calls)).not.toContain(proxyCred);
    expect(await service.load(actor)).toMatchObject(cfg);
    await expect(service.save(actor, { ...cfg, httpProxy: 'http://localhost:invalid-port' })).rejects.toThrow('SOURCE_CONFIG_INVALID');
  });

  it('enforces reader/egress permissions, snapshot narrowing, and rate limiting', async () => {
    const cfg = { baseUrl: 'http://gitlab.internal', repositoryPath: 'group/repo', allowedPaths: [], allowModelContent: false };
    const { service } = svcWith([{ config_value: JSON.stringify(cfg) }], [cfg.baseUrl]);
    await expect(service.inspect({ ...actor, permissions: [] }, 'manifest')).rejects.toThrow('SOURCE_READ_FORBIDDEN');
    await expect(service.inspect(actor, 'manifest', {}, true)).rejects.toThrow('SOURCE_MODEL_EGRESS_DENIED');

    const pubCfg = { ...baseCfg, allowedPaths: ['src/public/'], allowModelContent: true };
    const ref = { releaseId: 'r', commitSha: 'a'.repeat(40), treeDigest: 'b'.repeat(64) };
    const narrowed = new SourceManagementService(() => ({ execute: vi.fn(async (_s, v) => [[{ config_value: JSON.stringify(v[0] === 'source.gitlab' ? pubCfg : ref) }], []]) }), [pubCfg.baseUrl]);
    vi.spyOn(narrowed as any, 'deployment').mockReturnValue(ref);
    const snapshots = { manifest: vi.fn(async () => ({ projectId: 'group/project', files: [{ path: 'src/private/a.ts' }] })), read: vi.fn() };
    vi.spyOn(narrowed as any, 'snapshots').mockReturnValue(snapshots);
    await expect(narrowed.inspect(actor, 'read', { path: 'src/private/a.ts', startLine: 1, endLine: 1 }, true)).rejects.toThrow('SOURCE_SNAPSHOT_POLICY_CHANGED');
    expect(snapshots.read).not.toHaveBeenCalled();
    snapshots.manifest.mockResolvedValue({ projectId: '8', files: [] });
    await expect(narrowed.inspect(actor, 'manifest')).rejects.toThrow('SOURCE_SNAPSHOT_POLICY_CHANGED');

    const { service: limited } = svcWith([], []);
    for (let i = 0; i < 30; i++) await expect(limited.inspect(actor, 'manifest')).rejects.toThrow('SOURCE_NOT_CONFIGURED');
    await expect(limited.inspect(actor, 'manifest')).rejects.toThrow('SOURCE_RATE_LIMITED');
  });

  it('audits saves, enforces admin/origin/token-free rules, and normalizes storage errors', async () => {
    const audit = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue(undefined as any);
    const { execute, service } = svcWith([]);
    await expect(service.save({ ...actor, permissions: [] }, baseCfg)).rejects.toThrow('SOURCE_ADMIN_REQUIRED');
    await expect(service.save(actor, { ...baseCfg, [TK]: 'fixture-forbidden-tok' } as any)).rejects.toThrow('SOURCE_CONFIG_INVALID');
    await expect(service.save(actor, { ...baseCfg, baseUrl: 'https://evil.test' })).rejects.toThrow('SOURCE_ORIGIN_DENIED');
    expect(execute).not.toHaveBeenCalled();
    await service.save(actor, baseCfg);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ userId: '1', configKey: 'source.gitlab' }));
    expect(JSON.stringify(execute.mock.calls)).not.toContain('fixture-forbidden-tok');

    const broken = new SourceManagementService(() => ({ execute: async () => { throw new Error('database Auth: fixture-val'); } }));
    await expect(broken.load(actor)).rejects.toThrow(/^SOURCE_STORAGE_UNAVAILABLE$/);
  });
});

describe('Git repository configuration', () => {
  const cfg = { provider: 'gitlab' as const, baseUrl: 'https://gitlab.example.test', repositoryPath: 'group/subgroup/project', allowedPaths: ['src/'], allowModelContent: false };
  it('saves subgroup paths and migrates legacy GitHub projectId on read', async () => {
    await expect(svcWith([], [cfg.baseUrl]).service.save(actor, cfg)).resolves.toMatchObject({ repositoryPath: cfg.repositoryPath });
    const legacy = { ...cfg, provider: 'github', repositoryPath: undefined, projectId: 'owner/repo' };
    await expect(svcWith([{ config_value: JSON.stringify(legacy) }], [cfg.baseUrl]).service.load(actor)).resolves.toMatchObject({ repositoryPath: 'owner/repo' });
  });
  it.each(['123', '../repo', 'group/../repo', 'group//repo', 'group/repo.git', `group/repo?${TK}=x`])('rejects invalid repository path %s', async repositoryPath => {
    const { execute, service } = svcWith([], [cfg.baseUrl]);
    await expect(service.save(actor, { ...cfg, repositoryPath })).rejects.toThrow('SOURCE_CONFIG_INVALID');
    expect(execute).not.toHaveBeenCalled();
  });
});
