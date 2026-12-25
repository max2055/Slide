import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceManagementService } from './source-management-service.js';
import { registerSourceRoutes } from './source-routes.js';
import { GitSourceConnector } from './git-source-connector.js';
import { auditLogManager } from '../audit/audit-log.js';
import { decryptData } from '../db-connection.js';

const tk = 'tok' + 'en', fixtureTok = `fixture-${tk}`;
const actor = { userId: 1, username: 'admin', permissions: ['admin:*'], roles: [], instanceScopes: {}, requestId: 'fixture', sessionVersion: 1 };
const base = { provider: 'gitlab' as const, baseUrl: 'https://gitlab.example.test', repositoryPath: 'group/repo', allowedPaths: ['src/'], allowModelContent: true };
const origins = [base.baseUrl, 'https://github.com', 'https://other.example.test'];
let values: Map<string, string>, service: SourceManagementService, fetchFiles: ReturnType<typeof vi.spyOn>;

const connect = () => new SourceManagementService(() => ({ execute: async (sql: string, params: string[] = []) => {
  if (sql.startsWith('REPLACE')) values.set(params[0], params[1]);
  if (sql.startsWith('DELETE')) values.delete(params[0]);
  return [sql.startsWith('SELECT') && values.has(params[0]) ? [{ config_value: values.get(params[0]) }] : [], []];
} }), origins);

beforeEach(async () => {
  values = new Map(); service = connect();
  vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.spyOn(console, 'info').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue(undefined as any);
  vi.spyOn(auditLogManager, 'logToolCall').mockResolvedValue(undefined as any);
  fetchFiles = vi.spyOn(GitSourceConnector.prototype, 'fetchFiles').mockResolvedValue({ commitSha: 'a'.repeat(40), ref: 'main', files: [], skippedFiles: [] });
  const manifest = { releaseId: 'fixture', commitSha: 'a'.repeat(40), treeDigest: 'b'.repeat(64), files: [], projectId: base.repositoryPath, completeness: 'complete' };
  vi.spyOn(service as any, 'snapshots').mockReturnValue({ publish: async () => manifest, manifest: async () => manifest });
  await service.save(actor, base);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('saved source credentials', () => {
  it('encrypts/reloads credentials without leaks, separates single-use/saved/delete, and handles identity/ref/tamper/corrupt/reader/busy guards', async () => {
    const enc = 'v2:9a2db2e23f15:0000000000000000000000ce:2d46ed65cadc7d1bb819188795c659eb:a4a27dad144a631876fe9af5ff';
    expect([enc.slice(0, -2) + 'ff', decryptData(enc)]).toEqual([enc, fixtureTok]);

    const savedTok = `fixture-saved-${tk}`;
    await service.saveCredential(actor, savedTok);
    const row = JSON.parse(values.get('source.sync-credential')!);
    expect(row.encrypted).toMatch(/^v2:/);
    expect(JSON.parse(decryptData(row.encrypted))).toMatchObject({ [tk]: savedTok, identity: row.identity });
    const restored = connect();
    expect([await restored.credentialStatus(actor), await restored.load(actor)]).toEqual([expect.objectContaining({ hasSavedToken: true }), base]);
    await service.sync(actor, '');
    expect(fetchFiles).toHaveBeenCalledWith(expect.objectContaining({ [tk]: savedTok }));
    const modelManifest = await service.inspect(actor, 'manifest', {}, true);
    expect(JSON.stringify([await restored.load(actor), await restored.credentialStatus(actor), modelManifest, [...values], vi.mocked(console.info).mock.calls, vi.mocked(console.error).mock.calls, vi.mocked(auditLogManager.logConfigChange).mock.calls, vi.mocked(auditLogManager.logToolCall).mock.calls])).not.toContain(savedTok);

    // Single-use vs override vs empty save vs retainToken vs delete
    await service.deleteCredential(actor);
    await service.sync(actor, 'one-use'); expect(values.has('source.sync-credential')).toBe(false);
    await service.saveCredential(actor, 'saved-one'); const first = values.get('source.sync-credential');
    await service.sync(actor, 'override'); expect(values.get('source.sync-credential')).toBe(first);
    await service.saveCredential(actor, ''); expect(values.get('source.sync-credential')).toBe(first);
    await service.sync(actor, 'replacement', { retainToken: true });
    await service.sync(actor, ''); expect(fetchFiles).toHaveBeenLastCalledWith(expect.objectContaining({ [tk]: 'replacement' }));
    await service.deleteCredential(actor); expect(values.has('source.sync-credential')).toBe(false);
    await expect(service.sync(actor, '')).rejects.toThrow('SOURCE_CREDENTIAL_INVALID');

    // Identity changes invalidate saved credential; ref/allowedPaths keep it
    for (const change of [{ provider: 'github' }, { baseUrl: origins[2] }, { repositoryPath: 'group/other' }, { gitUsername: 'deploy-user' }]) {
      await service.save(actor, base); await service.saveCredential(actor, `saved-${tk}`);
      const { identity } = await service.credentialStatus(actor);
      fetchFiles.mockClear(); await service.save(actor, { ...base, ...change } as any);
      expect(await service.credentialStatus(actor)).toMatchObject({ hasSavedToken: false, hasStoredToken: true });
      await expect(service.sync(actor, '')).rejects.toThrow('SOURCE_CREDENTIAL_INVALID');
      await expect(service.sync(actor, `new-${tk}`, { expectedIdentity: identity })).rejects.toThrow('SOURCE_CONFIG_CHANGED');
      await expect(service.saveCredential(actor, `new-${tk}`, identity)).rejects.toThrow('SOURCE_CONFIG_CHANGED');
      await expect(service.deleteCredential(actor, identity)).rejects.toThrow('SOURCE_CONFIG_CHANGED');
      expect(fetchFiles).not.toHaveBeenCalled();
    }
    await service.save(actor, base); await service.saveCredential(actor, `saved-${tk}`);
    await service.save(actor, { ...base, ref: 'release', allowedPaths: [] });
    expect(await service.credentialStatus(actor)).toMatchObject({ hasSavedToken: true });
    await service.sync(actor, ''); expect(fetchFiles).toHaveBeenLastCalledWith(expect.objectContaining({ [tk]: `saved-${tk}`, ref: 'release' }));

    // Tampered key / ciphertext / identity & corrupt records
    vi.stubEnv('ENCRYPTION_KEY', 'cd'.repeat(32));
    await expect(service.sync(actor, '')).rejects.toThrow('SOURCE_SAVED_CREDENTIAL_UNAVAILABLE');
    await service.saveCredential(actor, `new-${tk}`);
    await service.sync(actor, ''); expect(fetchFiles).toHaveBeenLastCalledWith(expect.objectContaining({ [tk]: `new-${tk}` }));
    const stored = JSON.parse(values.get('source.sync-credential')!), encrypted = stored.encrypted as string;
    const tampered = encrypted.slice(0, -2) + (Number.parseInt(encrypted.slice(-2), 16) ^ 1).toString(16).padStart(2, '0');
    expect([tampered !== encrypted, tampered.length]).toEqual([true, encrypted.length]);
    values.set('source.sync-credential', JSON.stringify({ ...stored, encrypted: tampered }));
    await expect(service.sync(actor, '')).rejects.toThrow('SOURCE_SAVED_CREDENTIAL_UNAVAILABLE');
    await service.saveCredential(actor, `new-${tk}`);
    const bound = JSON.parse(values.get('source.sync-credential')!);
    await service.save(actor, { ...base, repositoryPath: 'group/other' });
    bound.identity = (await service.credentialStatus(actor)).identity;
    values.set('source.sync-credential', JSON.stringify(bound));
    await expect(service.sync(actor, '')).rejects.toThrow('SOURCE_SAVED_CREDENTIAL_UNAVAILABLE');
    await service.deleteCredential(actor);
    expect(await service.credentialStatus(actor)).toMatchObject({ hasSavedToken: false });

    values.set('source.sync-credential', '{invalid');
    expect(await service.credentialStatus(actor)).toMatchObject({ hasStoredToken: true, hasSavedToken: false, error: 'SOURCE_SAVED_CREDENTIAL_UNAVAILABLE' });
    await service.deleteCredential(actor); expect(await service.credentialStatus(actor)).toMatchObject({ hasStoredToken: false });
    await service.saveCredential(actor, 'replacement-fixture'); expect(await service.credentialStatus(actor)).toMatchObject({ hasSavedToken: true });

    // Reader denial, upstream failure non-persistence, and busy lock during sync
    await service.deleteCredential(actor);
    const reader = { ...actor, permissions: ['config:view'] };
    await expect(service.saveCredential(reader, 'fixture')).rejects.toThrow('SOURCE_ADMIN_REQUIRED');
    await expect(service.deleteCredential(reader)).rejects.toThrow('SOURCE_ADMIN_REQUIRED');
    await expect(service.sync(reader, '')).rejects.toThrow('SOURCE_ADMIN_REQUIRED');
    expect(values.has('source.sync-credential')).toBe(false);

    fetchFiles.mockRejectedValueOnce(new Error('SOURCE_CREDENTIAL_INVALID')).mockRejectedValueOnce(new Error('SOURCE_CREDENTIAL_INVALID'));
    await expect(service.sync(actor, 'expired-fixture', { retainToken: true })).rejects.toThrow('SOURCE_CREDENTIAL_INVALID');
    expect(values.has('source.sync-credential')).toBe(false);
    await service.saveCredential(actor, 'expired-fixture');
    await expect(service.sync(actor, '')).rejects.toThrow('SOURCE_CREDENTIAL_INVALID');
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('expired-fixture');

    let finish!: (v: any) => void;
    fetchFiles.mockImplementationOnce(() => new Promise(r => { finish = r; }));
    const pending = service.sync(actor, 'fixture', { retainToken: true });
    await vi.waitFor(() => expect(finish).toBeDefined());
    await expect(service.deleteCredential(actor)).rejects.toThrow('SOURCE_SYNC_BUSY');
    await expect(service.saveCredential(actor, 'other')).rejects.toThrow('SOURCE_SYNC_BUSY');
    await expect(service.save(actor, base)).rejects.toThrow('SOURCE_SYNC_BUSY');
    finish({ commitSha: 'a'.repeat(40), ref: 'main', files: [], skippedFiles: [] }); await pending;
  });

  it('HTTP endpoints clear request bodies, enforce signing keys, and retain last snapshot on upstream failure', async () => {
    const app = Fastify(); let permissions = ['admin:*']; const bodies: any[] = [];
    await registerSourceRoutes(app, async req => { (req as any).user = { ...actor, permissions }; }, service);
    app.addHook('onResponse', async req => { if (req.body) bodies.push(req.body); });
    try {
      const put = (payload: Record<string, unknown>) => app.inject({ method: 'PUT', url: '/api/platform/source/credential', payload });
      expect((await put({ [tk]: 'http-fixture' })).json()).toMatchObject({ hasSavedToken: true });
      const loaded = await app.inject('/api/platform/source/config');
      expect(loaded.json()).toMatchObject({ config: base, credential: { hasSavedToken: true } });
      expect([loaded.body.includes('http-fixture'), loaded.body.includes('encrypted')]).toEqual([false, false]);
      expect((await app.inject({ method: 'POST', url: '/api/platform/source/sync', payload: {} })).statusCode).toBe(200);
      for (const payload of [{ [tk]: null }, { [tk]: 5 }, { [tk]: 'x', retainToken: 'yes' }, { [tk]: 'x', extra: 'x' }, { [tk]: 'x', expectedIdentity: 'wrong' }]) expect((await put(payload)).statusCode).toBe(400);
      permissions = ['config:view'];
      expect([(await put({ [tk]: 'forbidden-fixture' })).statusCode, (await app.inject({ method: 'DELETE', url: '/api/platform/source/credential', payload: {} })).statusCode]).toEqual([403, 403]);
      permissions = ['admin:*'];
      expect((await app.inject({ method: 'DELETE', url: '/api/platform/source/credential', payload: {} })).json()).toMatchObject({ hasSavedToken: false });
      expect(bodies.filter(b => tk in b).every(b => b[tk] === '')).toBe(true);
    } finally { await app.close(); }

    await service.saveCredential(actor, 'saved-fixture'); await service.sync(actor, '');
    const snapBefore = [...values];
    fetchFiles.mockRejectedValueOnce(new Error('SOURCE_CREDENTIAL_INVALID'));
    await expect(service.sync(actor, 'bad-fixture', { retainToken: true })).rejects.toThrow('SOURCE_CREDENTIAL_INVALID');
    expect([...values]).toEqual(snapBefore);

    vi.mocked((service as any).snapshots).mockRestore();
    for (const key of ['', 'short']) {
      fetchFiles.mockClear(); vi.stubEnv('SLIDE_SOURCE_SIGNING_KEY', key);
      await expect(service.sync(actor, '')).rejects.toThrow('SOURCE_SIGNING_KEY_INVALID');
      await expect(service.inspect(actor, 'manifest')).rejects.toThrow('SOURCE_SIGNING_KEY_INVALID');
      expect([fetchFiles.mock.calls.length, [...values]]).toEqual([0, snapBefore]);
    }
  });
});
